'use strict';

const engine = require('../engine.js');
const { futuresFeed } = require('../binance.js');
const { strategy: scalpStrategy, maxExposure, initialPortfolio, scanScalp } = require('./scalp.js');

const defaults = {
  symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'], threshold: 5,
  strategy: 'sma', fast: 20, slow: 60, direction: 'both', leverage: 1,
  capital: 10000, exposure: 100, maintenanceRate: 0.5, fee: 5, slippage: 3
};
const scalpDefaults = { ...defaults, strategy: scalpStrategy, capital: 100, exposure: 10 };
const actionNames = {
  open_long: '模拟开多', close_long: '模拟平多', open_short: '模拟开空', close_short: '模拟平空',
  liquidate_long: '模拟多头强平', liquidate_short: '模拟空头强平'
};
const signalNames = { 1: '做多', 0: '空仓', '-1': '做空' };
const format = value => Number(value.toPrecision(7)).toString();

function validate(input) {
  const config = Object.fromEntries(Object.keys(defaults).map(key => [key, input[key]]));
  if (typeof config.strategy !== 'string') throw new Error('请选择有效的日线策略。');
  if (config.strategy === 'custom') {
    config.definition = input.definition;
    config.exposure = input.definition?.exposure;
  }
  if (['hold', 'custom', scalpStrategy].includes(config.strategy)) {
    config.fast = defaults.fast;
    config.slow = defaults.slow;
  }
  const { symbols, threshold } = config;
  if (!Array.isArray(symbols) || symbols.length < 1 || symbols.length > 10 ||
      new Set(symbols).size !== symbols.length || symbols.some(s => typeof s !== 'string' || !/^[\p{L}\p{N}]{1,28}USDT$/u.test(s))) {
    throw new Error('请填写 1 至 10 个不同的 USDT 永续合约代码。');
  }
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1000) throw new Error('涨跌阈值须大于 0 且不超过 1000%。');
  if (config.strategy === scalpStrategy) {
    if (config.exposure > maxExposure || config.leverage !== 1) throw new Error('AI 短线模式最多使用 10% 总权益，采用 1 倍杠杆。');
    engine.checkConfig(engineConfig({ ...config, strategy: 'hold' }, { lot: 1 }));
  } else {
    engine.checkConfig(engineConfig(config, { lot: 1 }));
  }
  return config;
}

function engineConfig(settings, rules) {
  // 仅复用回测参数校验，机器人始终按最新一根已收盘日线计算信号。
  const date = new Date().toISOString().slice(0, 10);
  return { ...settings, ...rules, market: 'perpetual', periods: 365, start: date, end: date };
}

function explain(signal) {
  if (signal.name) {
    if (signal.exitReason) return signal.name + (signal.exitReason === 'stopLoss' ? ' · 触发止损' : ' · 触发止盈');
    return signal.name + ' · ' + (signal.conditions || '维持当前方向');
  }
  if (signal.fastMA !== undefined) return `快均线 ${format(signal.fastMA)}，慢均线 ${format(signal.slowMA)}`;
  if (signal.entryChannel) {
    const { low, high } = signal.entryChannel;
    return `收盘 ${format(signal.close)}，入场通道 ${format(low)}–${format(high)}，退出通道 ${format(signal.exitChannel.low)}–${format(signal.exitChannel.high)}`;
  }
  return '按设定方向开仓持有';
}

function advance(settings, previous, quote) {
  const { symbol, time, price, changePct, mark, rules, bars, nextFundingTime } = quote;
  if (previous && time <= previous.time) return { position: previous, events: [] };
  const config = engineConfig(settings, rules);
  const signal = bars ? engine.dailySignal(bars, config, previous) : previous.signal;
  const changed = !previous || signal.target !== previous.signal.target;
  const fresh = signal.date !== previous?.signal.date;
  const account = engine.makePerpetualAccount(config, previous?.account);
  const execute = fresh && (settings.strategy !== 'hold' || !previous);
  const snapshot = account.observe({ ...quote, signalDate: signal.date }, execute ? signal.target : null);
  const stats = account.stats();
  const fees = account.trades.reduce((sum, item) => sum + item.commission, 0);
  const zone = Math.abs(changePct) >= settings.threshold ? Math.sign(changePct) : 0;
  const position = {
    symbol, time, price, mark, changePct, signal, reason: explain(signal), zone, nextFundingTime,
    account: snapshot, fees: (previous?.fees ?? 0) + fees, funding: (previous?.funding ?? 0) + stats.funding
  };
  const events = [];
  const add = (type, message, extra = {}) => events.push({ type, symbol, time, price, changePct, message, ...extra });
  if (zone && zone !== previous?.zone) {
    add('move', `24 小时${zone > 0 ? '上涨' : '下跌'} ${Math.abs(changePct).toFixed(2)}%，触及 ${settings.threshold}% 阈值 · 日线${signalNames[signal.target]}`);
  }
  if (changed) {
    add('signal', `${signal.date} 日线 · ${signalNames[signal.target]} · ${position.reason}`, { signal });
  }
  for (const trade of account.trades) {
    const type = trade.action.startsWith('liquidate') ? 'liquidation' : 'fill';
    add(type, `${actionNames[trade.action]} ${trade.units}，成交价 ${format(trade.price)} USDT`, { trade });
  }
  if (stats.skippedEntries) add('skip', '模拟开仓低于合约最小数量或名义金额，已跳过。');
  return { position, events };
}

async function scan(state, getFeed = futuresFeed, ask) {
  const signal = AbortSignal.timeout(45000);
  const quoteFor = await getFeed(signal);
  if (state.settings.strategy === scalpStrategy) return scanScalp(state, quoteFor, ask);
  const positions = { ...state.positions };
  const errors = {};
  const events = [];
  for (const symbol of state.settings.symbols) {
    try {
      const quote = await quoteFor(symbol, positions[symbol]);
      const update = advance(state.settings, positions[symbol], quote);
      positions[symbol] = update.position;
      events.push(...update.events);
    } catch (error) {
      errors[symbol] = signal.aborted ? '行情请求超时' : error.message;
    }
  }
  return {
    ...state, positions, errors, lastScan: Date.now(),
    events: [...events.reverse(), ...state.events].slice(0, 500)
  };
}

function initialState(settings = defaults) {
  const state = { settings, positions: {}, events: [], errors: {}, running: false, lastScan: null };
  if (settings.strategy === scalpStrategy) state.portfolio = initialPortfolio(settings.capital);
  return state;
}

module.exports = { validate, initialState, advance, scan, scalpDefaults };
