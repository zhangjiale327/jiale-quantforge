'use strict';

const { makePerpetualAccount } = require('../engine.js');

const strategy = 'ai_scalp';
const profitTarget = 2;
const maxExposure = 10;
const maxQuoteAge = 90000;

const initialPortfolio = capital => ({ cash: capital, equity: capital, reserved: 0, realized: 0, initialCapital: capital });
const emptyAccount = () => ({ equity: 0, walletBalance: 0, units: 0, entryPrice: 0, liquidated: false });

function totals(cash, positions, capital) {
  const values = Object.values(positions);
  return {
    cash,
    reserved: values.reduce((sum, position) => sum + (position.allocation || 0), 0),
    equity: cash + values.reduce((sum, position) => sum + position.account.equity, 0),
    realized: values.reduce((sum, position) => sum + (position.realized || 0), 0),
    initialCapital: capital
  };
}

function accountConfig(settings, quote, capital) {
  return { ...settings, ...quote.rules, capital, exposure: 100, leverage: 1 };
}

function estimatedNet(position, quote, settings) {
  const { units, entryPrice, walletBalance } = position.account;
  const exit = quote.price * (1 - Math.sign(units) * settings.slippage / 10000);
  const fee = Math.abs(units) * exit * settings.fee / 10000;
  return walletBalance + units * (exit - entryPrice) - fee - position.allocation;
}

function event(quote, type, message, extras = {}) {
  return { type, symbol: quote.symbol, time: quote.time, price: quote.price, changePct: quote.changePct, message, ...extras };
}

function tradeEvents(quote, account) {
  return account.trades.map(trade => {
    const opening = trade.action.startsWith('open_');
    const liquidation = trade.action.startsWith('liquidate_');
    const action = liquidation ? '模拟强平' : opening ? '模拟开仓' : '模拟平仓';
    const side = trade.action.endsWith('long') ? '多' : '空';
    return event(quote, liquidation ? 'liquidation' : 'fill',
      `${action}（${side}） ${trade.units}，成交价 ${trade.price} USDT`, { trade });
  });
}

function parseDecisions(raw, candidates, direction) {
  const data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  const allowed = new Set(candidates.map(item => item.symbol));
  if (!data || Object.keys(data).length !== 1 || !Array.isArray(data.decisions) ||
      data.decisions.length !== allowed.size) throw new Error('模型未返回完整开仓决策。');
  const decisions = new Map();
  for (const item of data.decisions) {
    if (!item || Object.keys(item).length !== 3 || !allowed.has(item.symbol) || decisions.has(item.symbol) ||
        !['long', 'short', 'skip'].includes(item.action) || typeof item.reason !== 'string' ||
        !item.reason.trim() || item.reason.length > 180) throw new Error('模型开仓决策无效。');
    if (item.action !== 'skip' && direction !== 'both' && item.action !== direction) {
      throw new Error('模型方向超出配置范围。');
    }
    decisions.set(item.symbol, { action: item.action, reason: item.reason.trim() });
  }
  return decisions;
}

async function askEntries(ask, candidates, settings, portfolio) {
  const prompt = [
    '分析以下币安永续合约已收盘的5分钟K线及最新报价。仅为本机虚拟资金模拟盘选择开多、开空或跳过。不得调用工具、访问文件或执行交易。',
    '根据信号强度、短期趋势、波动、手续费和滑点判断。没有明确机会时选skip，每个币种最多一个方向。不要编造数据或保证收益。',
    '只返回 JSON，格式为 {"decisions":[{"symbol":"BTCUSDT","action":"long|short|skip","reason":"180字以内中文理由"}]}。所有候选币种各返回一次。方向必须符合配置。',
    JSON.stringify({ direction: settings.direction, feeBp: settings.fee, slippageBp: settings.slippage,
      netTakeProfit: profitTarget, maxPositionPct: settings.exposure, portfolio, candidates })
  ].join('\n');
  return ask(prompt, raw => parseDecisions(raw, candidates, settings.direction));
}

async function scanScalp(state, quoteFor, ask, now = Date.now) {
  const settings = state.settings;
  const positions = { ...state.positions };
  let cash = state.portfolio.cash;
  const errors = {};
  const events = [];
  const candidates = [];
  const quotes = await Promise.allSettled(settings.symbols.map(symbol => quoteFor(symbol, positions[symbol], { intraday: true })));

  // 更新所有当前仓位、资金费和止盈后，再计算共享账户可用于新仓的资金。
  for (const [index, symbol] of settings.symbols.entries()) {
    const fetched = quotes[index];
    if (fetched.status === 'rejected') {
      errors[symbol] = fetched.reason.message;
      continue;
    }
    const quote = fetched.value;
    const previous = positions[symbol];
    if (previous && quote.time <= previous.time) continue;
    const signal = { date: new Date(quote.time).toISOString().slice(0, 10), target: Math.sign(previous?.account.units || 0) };
    const position = {
      ...previous, symbol, time: quote.time, price: quote.price, mark: quote.mark, changePct: quote.changePct,
      nextFundingTime: quote.nextFundingTime, signal, reason: previous?.reason || '等待模型判断',
      account: previous?.account || emptyAccount(), allocation: previous?.allocation || 0,
      realized: previous?.realized || 0, funding: previous?.funding || 0, fees: previous?.fees || 0
    };
    const zone = Math.abs(quote.changePct) >= settings.threshold ? Math.sign(quote.changePct) : 0;
    if (zone && zone !== previous?.zone) events.push(event(quote, 'move', `24小时涨跌 ${quote.changePct.toFixed(2)}%`));
    position.zone = zone;
    let closed = false;
    if (position.account.units) {
      const account = makePerpetualAccount(accountConfig(settings, quote, position.allocation), position.account);
      position.account = account.observe(quote, null);
      if (position.account.units && estimatedNet(position, quote, settings) >= profitTarget) {
        position.account = account.observe({ ...quote, funding: [] }, 0);
        position.reason = '预计扣除费用后达到 2 USDT，执行模拟止盈';
      }
      position.funding += account.stats().funding;
      position.fees += account.trades.reduce((sum, trade) => sum + trade.commission, 0);
      events.push(...tradeEvents(quote, account));
      if (!position.account.units) {
        const gain = position.account.walletBalance - position.allocation;
        cash += position.account.walletBalance;
        position.realized += gain;
        position.signal.target = 0;
        position.reason = position.account.liquidated ? '模拟强平' : `止盈完成，净盈利 ${gain.toFixed(2)} USDT`;
        position.account = emptyAccount();
        position.allocation = 0;
        closed = true;
        events.push(event(quote, 'decision', position.reason));
      }
    }
    positions[symbol] = position;
    if (closed || position.account.units || !quote.recent?.length) continue;
    const candle = quote.recent.at(-1).time;
    if (position.lastDecisionCandle === candle) continue;
    const equity = totals(cash, positions, settings.capital).equity;
    const budget = Math.min(cash, equity * settings.exposure / 100);
    const minimum = Math.max(quote.rules.minNotional, quote.rules.minQty * quote.price);
    if (budget / (1 + settings.fee / 10000) < minimum) {
      position.reason = '仓位上限低于交易所下单门槛';
      continue;
    }
    candidates.push({ symbol, quote, candle, input: { symbol, price: quote.price, mark: quote.mark,
      change24hPct: quote.changePct, minNotional: quote.rules.minNotional, candles: quote.recent } });
  }

  if (candidates.length && !settings.symbols.some(symbol => positions[symbol]?.account.units &&
      (errors[symbol] || Math.abs(now() - positions[symbol].time) > maxQuoteAge))) {
    let decisions;
    let decisionError;
    try {
      if (typeof ask !== 'function') throw new Error('模型尚未配置');
      decisions = await askEntries(ask, candidates.map(candidate => candidate.input), settings, totals(cash, positions, settings.capital));
    } catch (error) {
      decisionError = error.message;
    }
    for (const { symbol, quote, candle } of candidates) {
      const position = positions[symbol];
      position.lastDecisionCandle = candle;
      const decision = decisions?.get(symbol);
      position.reason = decisionError ? '模型无法决策，跳过开仓：' + decisionError : decision
        ? decision.reason : '模型没有返回有效方向';
      events.push(event(quote, 'decision', '模型 · ' + position.reason, { decision: decision?.action || 'skip' }));
      if (!decision || decision.action === 'skip' || Math.abs(now() - quote.time) > maxQuoteAge) continue;
      const budget = Math.min(cash, totals(cash, positions, settings.capital).equity * settings.exposure / 100);
      if (budget <= 0) continue;
      const account = makePerpetualAccount(accountConfig(settings, quote, budget));
      const target = decision.action === 'long' ? 1 : -1;
      const snapshot = account.observe({ ...quote, funding: [], signalDate: position.signal.date }, target);
      if (!snapshot.units && !account.trades.length) {
        position.reason = '开仓金额或数量低于交易所下单门槛';
        events.push(event(quote, 'skip', position.reason));
        continue;
      }
      cash -= budget;
      position.account = snapshot;
      position.allocation = budget;
      position.signal.target = Math.sign(snapshot.units);
      position.fees += account.trades.reduce((sum, trade) => sum + trade.commission, 0);
      events.push(...tradeEvents(quote, account));
      if (!snapshot.units) {
        cash += snapshot.walletBalance;
        position.realized += snapshot.walletBalance - budget;
        position.account = emptyAccount();
        position.allocation = 0;
      }
    }
  }
  return { ...state, portfolio: totals(cash, positions, settings.capital), positions, errors,
    lastScan: now(), events: [...events.reverse(), ...state.events].slice(0, 500) };
}

module.exports = { strategy, profitTarget, maxExposure, initialPortfolio, estimatedNet, scanScalp, parseDecisions };
