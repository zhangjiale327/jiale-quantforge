'use strict';

const engine = require('../engine.js');
const { futuresFeed } = require('../binance.js');
const { recordScalp } = require('./decisions');
const { strategy: scalpStrategy, maxExposure, initialPortfolio, scanScalp } = require('./scalp.js');
const {
  riskDefaults, initialRisk, totalEquity, positionRisk, portfolioGuard, resumeBlock, updateRisk, limitReason
} = require('./risk.js');
const { levels } = require('./trade-notice.js');

const defaults = {
  symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'], threshold: 5,
  strategy: 'sma', fast: 20, slow: 60, direction: 'both', leverage: 1,
  capital: 10000, exposure: 100, maintenanceRate: 0.5, fee: 5, slippage: 3,
  universe: 'watch',
  ...riskDefaults.daily
};
const scalpDefaults = {
  ...defaults, strategy: scalpStrategy, capital: 100, exposure: 10,
  universe: 'all',
  ...riskDefaults.scalp
};
const actionNames = {
  open_long: '模拟开多', close_long: '模拟平多', open_short: '模拟开空', close_short: '模拟平空',
  liquidate_long: '模拟多头强平', liquidate_short: '模拟空头强平'
};
const signalNames = { 1: '做多', 0: '空仓', '-1': '做空' };
const format = value => Number(value.toPrecision(7)).toString();

function validate(input) {
  const base = input?.strategy === scalpStrategy ? riskDefaults.scalp : riskDefaults.daily;
  const config = Object.fromEntries(Object.keys(defaults).map(key =>
    [key, input?.[key] === undefined ? base[key] : input[key]]));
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
  config.universe = config.strategy === scalpStrategy ? 'all' : 'watch';
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1000) throw new Error('涨跌阈值须大于 0 且不超过 1000%。');
  if (!Number.isFinite(config.maxLossUsdt) || config.maxLossUsdt < 0 || config.maxLossUsdt > 1e12) {
    throw new Error('单笔最大亏损须为 0 至 1 万亿 USDT，填 0 表示关闭。');
  }
  if (!Number.isInteger(config.maxHoldMinutes) || config.maxHoldMinutes < 0 || config.maxHoldMinutes > 525600) {
    throw new Error('最长持仓时间须为 0 至 525,600 分钟的整数，填 0 表示关闭。');
  }
  if (!Number.isFinite(config.dailyLossLimitUsdt) || config.dailyLossLimitUsdt < 0 || config.dailyLossLimitUsdt > 1e12) {
    throw new Error('单日亏损上限须为 0 至 1 万亿 USDT，填 0 表示关闭。');
  }
  if (!Number.isFinite(config.maxDrawdownPct) || config.maxDrawdownPct < 0 || config.maxDrawdownPct > 100) {
    throw new Error('总权益回撤上限须为 0 至 100%，填 0 表示关闭。');
  }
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

// 先对所有币种结算资金费、止损和退出信号，确认组合仍可交易后再开仓。
function prepare(settings, previous, quote) {
  const { symbol, time, price, changePct, mark, rules, bars, nextFundingTime } = quote;
  const config = engineConfig(settings, rules);
  const account = engine.makePerpetualAccount(config, previous?.account);
  const observed = account.observe(quote, null);
  const position = {
    symbol, time, price, mark, changePct, nextFundingTime, account: observed,
    zone: Math.abs(changePct) >= settings.threshold ? Math.sign(changePct) : 0,
    openedAt: previous?.openedAt ?? previous?.time,
    tradeStartEquity: previous?.tradeStartEquity ?? previous?.account.walletBalance,
    funding: (previous?.funding ?? 0) + account.stats().funding, fees: previous?.fees ?? 0
  };
  let forced = positionRisk(position, quote, settings);
  const signal = forced ? { ...previous.signal, date: bars?.at(-1)?.date ?? previous.signal.date, target: 0 } :
    bars ? engine.dailySignal(bars, config, previous) : previous.signal;
  const fresh = signal.date !== previous?.signal.date;
  const execute = fresh && (settings.strategy !== 'hold' || !previous);
  const order = { ...quote, funding: [], signalDate: signal.date };
  if (observed.units && (forced || (execute && signal.target !== Math.sign(observed.units)))) {
    position.account = account.observe(order, 0);
  }
  function enter() {
    if (forced || !execute || !signal.target || position.account.units || position.account.liquidated) return;
    position.tradeStartEquity = position.account.walletBalance;
    position.openedAt = time;
    position.account = account.observe(order, signal.target);
    forced = positionRisk(position, quote, settings);
    if (forced) position.account = account.observe(order, 0);
  }
  function finish(halt) {
    if (halt && position.account.units) position.account = account.observe(order, 0);
    if (!position.account.units) position.openedAt = position.tradeStartEquity = null;
    const exit = forced || halt;
    position.signal = exit ? { ...signal, target: 0 } : signal;
    position.reason = exit ? exit.message : explain(signal);
    position.fees += account.trades.reduce((sum, trade) => sum + trade.commission, 0);
    const events = [];
    const add = (type, message, extra = {}) => events.push({ type, symbol, time, price, changePct, message, ...extra });
    if (position.zone && position.zone !== previous?.zone) {
      add('move', `24 小时${position.zone > 0 ? '上涨' : '下跌'} ${Math.abs(changePct).toFixed(2)}%，触及 ${settings.threshold}% 阈值 · 日线${signalNames[position.signal.target]}`);
    }
    if (!exit && signal.target !== previous?.signal.target) {
      add('signal', `${signal.date} 日线 · ${signalNames[signal.target]} · ${position.reason}`, { signal });
    }
    if (forced) add('risk', '风控平仓 · ' + forced.message, { risk: forced.code });
    for (const trade of account.trades) {
      const type = trade.action.startsWith('liquidate') ? 'liquidation' : 'fill';
      const opening = trade.action.startsWith('open_');
      const extras = { trade, reason: position.reason };
      if (opening && position.account.units) {
        Object.assign(extras, { allocation: position.account.walletBalance, ...levels(position, quote, settings) });
      } else if (!opening) {
        const start = previous?.tradeStartEquity ?? previous?.account.walletBalance;
        extras.entryPrice = previous?.account.entryPrice;
        extras.pnl = Number.isFinite(start) ? position.account.walletBalance - start : null;
        extras.equity = position.account.equity;
      }
      add(type, `${actionNames[trade.action]} ${trade.units}，成交价 ${format(trade.price)} USDT`, extras);
    }
    if (account.stats().skippedEntries) add('skip', '模拟开仓低于合约最小数量或名义金额，已跳过。');
    return { position, events };
  }
  return { position, enter, finish };
}

function advance(settings, previous, quote) {
  if (previous && quote.time <= previous.time) return { position: previous, events: [] };
  const step = prepare(settings, previous, quote);
  step.enter();
  return step.finish();
}

async function scan(state, getFeed = futuresFeed, ask, now = Date.now, audit) {
  if (state.risk?.halted && !state.risk.pending?.length) return { ...state, running: false };
  const signal = AbortSignal.timeout(state.settings.universe === 'all' ? 90000 : 45000);
  const quoteFor = await getFeed(signal);
  if (state.settings.strategy === scalpStrategy) {
    return audit ? recordScalp(state, quoteFor, ask, now, audit) : scanScalp(state, quoteFor, ask, now);
  }
  const updated = { ...state, positions: { ...state.positions }, errors: {} };
  const steps = [];
  const guard = portfolioGuard(state, now());
  for (const symbol of state.risk?.halted ? state.risk.pending : state.settings.symbols) {
    try {
      const previous = state.positions[symbol];
      const quote = await quoteFor(symbol, previous);
      if (previous && quote.time <= previous.time) throw new Error('行情尚未更新');
      const step = prepare(state.settings, previous, quote);
      updated.positions[symbol] = step.position;
      steps.push(step);
    } catch (error) {
      updated.errors[symbol] = signal.aborted ? '行情请求超时' : error.message;
    }
  }
  let halt = guard.check(totalEquity(updated));
  for (const step of steps) {
    if (halt) break;
    step.enter();
    halt = guard.check(totalEquity(updated));
  }
  return guard.finish(updated, steps.flatMap(step => step.finish(halt).events));
}

function initialState(settings = defaults) {
  const state = { settings, positions: {}, events: [], errors: {}, running: false, lastScan: null };
  if (settings.strategy === scalpStrategy) state.portfolio = initialPortfolio(settings.capital);
  state.risk = initialRisk(totalEquity(state));
  return state;
}

function restoreState(saved) {
  const settings = validate(saved.settings);
  const state = { ...saved, settings };
  state.risk ||= initialRisk(totalEquity(state), state.lastScan || Date.now());
  if (state.risk.halted) {
    state.running = false;
    state.risk.pending = Object.keys(state.positions).filter(symbol => state.positions[symbol]?.account.units);
  }
  for (const [symbol, position] of Object.entries(state.positions)) {
    if (!position.account.units) continue;
    const entry = state.events.find(item => item.symbol === symbol && item.trade?.action.startsWith('open_'));
    position.openedAt ??= entry?.time ?? position.time;
    position.tradeStartEquity ??= position.allocation ??
      (entry ? entry.trade.cash + entry.trade.commission : position.account.walletBalance);
  }
  return state;
}

function resetState(state, input) {
  if (state.risk?.pending?.length) throw new Error('风控平仓尚未完成，请等待行情恢复。');
  return initialState(validate(input || state.settings));
}

function startState(state, input, time = Date.now()) {
  if (state.risk?.pending?.length) throw new Error('风控平仓尚未完成，请等待行情恢复。');
  const settings = validate(input);
  const changed = Object.keys(settings).some(key => key !== 'threshold' && !Object.hasOwn(riskDefaults.daily, key) &&
    JSON.stringify(settings[key]) !== JSON.stringify(state.settings[key]));
  const next = changed ? initialState(settings) : { ...state, settings };
  if (next.risk.halted) {
    const blocked = resumeBlock(next, time);
    if (blocked) throw new Error(blocked);
    const equity = totalEquity(next);
    const risk = updateRisk(next.risk, equity, time);
    const resetPeak = risk.code === 'drawdown' || limitReason(risk, settings)?.code === 'drawdown';
    next.risk = { ...initialRisk(equity, time), dayStartEquity: risk.dayStartEquity, dailyLoss: risk.dailyLoss,
      peakEquity: resetPeak ? equity : risk.peakEquity, drawdownPct: resetPeak ? 0 : risk.drawdownPct };
  }
  return { changed, next: { ...next, running: true, errors: {} } };
}

module.exports = { validate, initialState, advance, scan, restoreState, startState, resetState, scalpDefaults };
