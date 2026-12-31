'use strict';

const { makePerpetualAccount } = require('../engine.js');
const { estimatedNet, positionRisk, portfolioGuard } = require('./risk.js');
const { levels } = require('./trade-notice.js');

const strategy = 'ai_scalp';
const profitTarget = 2;
const maxExposure = 10;
const maxQuoteAge = 90000;
const maxCandidates = 8;
const minQuoteVolume = 1000000;
const keepDecisionMs = 30 * 60000;

function heldSymbols(positions) {
  return Object.keys(positions).filter(symbol => positions[symbol]?.account.units);
}

function pickUniverse(board, listed, held, settings, equity, cash) {
  const allowed = new Set(listed);
  const budget = Math.min(cash, equity * settings.exposure / 100);
  return board.filter(row => allowed.has(row.symbol) && !held.has(row.symbol) &&
      row.quoteVolume >= minQuoteVolume &&
      budget / (1 + settings.fee / 10000) >= Math.max(row.rules.minNotional, row.rules.minQty * row.price))
    .sort((a, b) => Math.abs(b.changePct) * Math.log10(b.quoteVolume + 10) -
      Math.abs(a.changePct) * Math.log10(a.quoteVolume + 10))
    .slice(0, maxCandidates)
    .map(row => row.symbol);
}

function prunePositions(positions, keep, now) {
  for (const [symbol, position] of Object.entries(positions)) {
    if (keep.has(symbol) || position.account.units || position.realized) continue;
    if (position.lastDecisionCandle && now - position.lastDecisionCandle <= keepDecisionMs) continue;
    delete positions[symbol];
  }
}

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

function event(quote, type, message, extras = {}) {
  return { type, symbol: quote.symbol, time: quote.time, price: quote.price, changePct: quote.changePct, message, ...extras };
}

function tradeEvents(quote, account, extras = {}) {
  return account.trades.map(trade => {
    const opening = trade.action.startsWith('open_');
    const liquidation = trade.action.startsWith('liquidate_');
    const action = liquidation ? '模拟强平' : opening ? '模拟开仓' : '模拟平仓';
    const side = trade.action.endsWith('long') ? '多' : '空';
    return event(quote, liquidation ? 'liquidation' : 'fill',
      `${action}（${side}） ${trade.units}，成交价 ${trade.price} USDT`, { trade, ...extras });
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

async function scanScalp(state, quoteFor, ask, now = Date.now, checks = {}) {
  const settings = state.settings;
  const scanTime = now();
  if (state.risk?.halted && !state.risk.pending?.length) return { ...state, running: false };
  const guard = portfolioGuard(state, scanTime);
  const positions = { ...state.positions };
  let cash = state.portfolio.cash;
  const errors = {};
  const events = [];
  const candidates = [];
  const held = new Set(heldSymbols(positions));
  let symbols = state.risk?.halted ? state.risk.pending : settings.symbols;
  if (!state.risk?.halted && settings.universe === 'all' &&
      typeof quoteFor.list === 'function' && typeof quoteFor.board === 'function') {
    try {
      const [listed, board] = await Promise.all([quoteFor.list(), quoteFor.board()]);
      symbols = [...new Set([...held, ...pickUniverse(board, listed, held, settings, state.portfolio.equity, cash)])];
    } catch (error) {
      return guard.finish({ ...state, errors: { 行情: error.message } }, events);
    }
  }
  const quotes = await Promise.allSettled(symbols.map(symbol => quoteFor(symbol, positions[symbol], { intraday: true })));
  const quoteMap = new Map();

  function settle(position, quote, account, forced, halt = false) {
    const opened = position.account.units;
    const entryPrice = position.account.entryPrice;
    const allocation = position.allocation;
    if (position.account.units && (forced || estimatedNet(position, quote, settings) >= profitTarget)) {
      position.account = account.observe({ ...quote, funding: [] }, 0);
    }
    position.funding += account.stats().funding;
    position.fees += account.trades.reduce((sum, trade) => sum + trade.commission, 0);
    const closed = opened && !position.account.units;
    const gain = closed ? position.account.walletBalance - allocation : null;
    events.push(...tradeEvents(quote, account, closed ? {
      reason: position.account.liquidated ? '模拟强平' : forced?.message || `止盈完成，净盈利 ${gain.toFixed(2)} USDT`,
      entryPrice, allocation, pnl: gain
    } : opened ? { reason: position.reason, allocation, ...levels(position, quote, settings) } : {}));
    if (position.account.units) return;
    cash += position.account.walletBalance;
    position.realized += gain;
    position.signal.target = 0;
    position.reason = position.account.liquidated ? '模拟强平' : forced?.message ||
      `止盈完成，净盈利 ${gain.toFixed(2)} USDT`;
    position.account = emptyAccount();
    position.allocation = 0;
    position.openedAt = null;
    position.tradeStartEquity = null;
    if (!halt) events.push(forced ? event(quote, 'risk', '风控平仓 · ' + forced.message, { risk: forced.code })
      : event(quote, 'decision', position.reason));
  }

  // 更新所有当前仓位、资金费和止盈后，再计算共享账户可用于新仓的资金。
  for (const [index, symbol] of symbols.entries()) {
    const fetched = quotes[index];
    if (fetched.status === 'rejected') {
      errors[symbol] = fetched.reason.message;
      continue;
    }
    const quote = fetched.value;
    const previous = positions[symbol];
    if ((previous && quote.time <= previous.time) || Math.abs(now() - quote.time) > maxQuoteAge) {
      errors[symbol] = '行情尚未更新或已过期';
      continue;
    }
    quoteMap.set(symbol, quote);
    const signal = { date: new Date(quote.time).toISOString().slice(0, 10), target: Math.sign(previous?.account.units || 0) };
    const position = {
      ...previous, symbol, time: quote.time, price: quote.price, mark: quote.mark, changePct: quote.changePct,
      nextFundingTime: quote.nextFundingTime, signal, reason: previous?.reason || '等待模型判断',
      account: previous?.account || emptyAccount(), allocation: previous?.allocation || 0,
      realized: previous?.realized || 0, funding: previous?.funding || 0, fees: previous?.fees || 0,
      openedAt: previous?.openedAt ?? (previous?.account?.units ? previous.time : null)
    };
    const zone = Math.abs(quote.changePct) >= settings.threshold ? Math.sign(quote.changePct) : 0;
    if (zone && zone !== previous?.zone) events.push(event(quote, 'move', `24小时涨跌 ${quote.changePct.toFixed(2)}%`));
    position.zone = zone;
    if (position.account.units) {
      const account = makePerpetualAccount(accountConfig(settings, quote, position.allocation), position.account);
      position.account = account.observe(quote, null);
      settle(position, quote, account, positionRisk(position, quote, settings));
    }
    positions[symbol] = position;
    if (previous?.account.units || !quote.recent?.length) continue;
    const candle = quote.recent.at(-1).time;
    if (position.lastDecisionCandle === candle) continue;
    const equity = totals(cash, positions, settings.capital).equity;
    const budget = Math.min(cash, equity * settings.exposure / 100);
    const minimum = Math.max(quote.rules.minNotional, quote.rules.minQty * quote.price);
    if (budget / (1 + settings.fee / 10000) < minimum) {
      position.reason = '仓位上限低于交易所下单门槛';
      checks[symbol] = { code: 'minimum', reason: position.reason, budget, minimum };
      continue;
    }
    candidates.push({ symbol, quote, candle, input: { symbol, price: quote.price, mark: quote.mark,
      change24hPct: quote.changePct, minNotional: quote.rules.minNotional, candles: quote.recent } });
  }

  const portfolio = () => totals(cash, positions, settings.capital);
  let halt = guard.check(portfolio().equity);
  const blocked = !halt && candidates.length && heldSymbols(positions).some(symbol =>
      errors[symbol] || Math.abs(now() - positions[symbol].time) > maxQuoteAge);
  if (blocked) {
    for (const { symbol } of candidates) checks[symbol] = { code: 'unpriced', reason: '已有持仓缺少有效报价' };
  }
  if (!halt && candidates.length && !blocked) {    let decisions;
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
      if (!decision || decision.action === 'skip') {
        checks[symbol] = { code: decision ? 'skip' : 'error', reason: position.reason };
        continue;
      }
      const quoteAgeMs = now() - quote.time;
      if (Math.abs(quoteAgeMs) > maxQuoteAge) {
        checks[symbol] = { code: 'stale', reason: '模型返回时行情已过期', quoteAgeMs };
        continue;
      }
      const budget = Math.min(cash, totals(cash, positions, settings.capital).equity * settings.exposure / 100);
      if (budget <= 0) {
        checks[symbol] = { code: 'cash', reason: '可用预算不足', budget };
        continue;
      }
      const account = makePerpetualAccount(accountConfig(settings, quote, budget));
      const target = decision.action === 'long' ? 1 : -1;
      const snapshot = account.observe({ ...quote, funding: [], signalDate: position.signal.date }, target);
      if (!snapshot.units && !account.trades.length) {
        position.reason = '开仓金额或数量低于交易所下单门槛';
        checks[symbol] = { code: 'minimum', reason: position.reason, budget };
        events.push(event(quote, 'skip', position.reason));
        continue;
      }
      checks[symbol] = { code: 'filled', reason: '模拟开仓成交', budget, quoteAgeMs };
      cash -= budget;
      position.account = snapshot;
      position.allocation = budget;
      position.signal.target = Math.sign(snapshot.units);
      position.openedAt = quote.time;
      position.tradeStartEquity = budget;
      events.push(...tradeEvents(quote, account, {
        reason: position.reason, allocation: budget, ...levels(position, quote, settings)
      }));
      account.trades.length = 0;
      settle(position, quote, account, positionRisk(position, quote, settings));
      halt = guard.check(portfolio().equity);
      if (halt) break;
    }
  }
  if (halt) {
    for (const { symbol } of candidates) {
      checks[symbol] ||= { code: halt.code, reason: halt.message };
    }
    for (const [symbol, quote] of quoteMap) {
      const position = positions[symbol];
      if (!position.account.units) continue;
      const account = makePerpetualAccount(accountConfig(settings, quote, position.allocation), position.account);
      settle(position, quote, account, halt, true);
    }
  }
  prunePositions(positions, new Set(symbols), scanTime);
  return guard.finish({ ...state, portfolio: portfolio(), positions, errors }, events);
}

module.exports = { strategy, profitTarget, maxExposure, initialPortfolio, estimatedNet, scanScalp, parseDecisions, pickUniverse };
