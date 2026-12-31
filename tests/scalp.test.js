'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scalpDefaults, initialState, validate } = require('../bot/robot.js');
const { scanScalp, parseDecisions, pickUniverse } = require('../bot/scalp.js');

const base = Date.UTC(2026, 11, 30, 6, 0);
const settings = validate({ ...scalpDefaults, symbols: ['ASSETUSDT', 'OTHERUSDT'] });
const state = () => initialState(settings);
const quote = (symbol, price, time, extra = {}) => ({
  symbol, time, price, mark: price, changePct: 1, nextFundingTime: time + 3600000,
  recent: [{ time: Math.floor(time / 300000) * 300000 - 300000, close: price }],
  funding: [], rules: { lot: 0.001, minQty: 0.001, minNotional: 5 }, ...extra
});

function model(actions, calls = []) {
  return async (prompt, parse) => {
    const input = JSON.parse(prompt.split('\n').at(-1));
    calls.push(input);
    return parse(JSON.stringify({ decisions: input.candidates.map(({ symbol }) =>
      ({ symbol, action: actions[symbol] || 'skip', reason: '模拟测试' })) }));
  };
}

test('共享 100 U，每笔名义金额和预算不超过下单时总权益 10%，多空均须模型确认', async () => {
  const calls = [];
  const result = await scanScalp(state(), async symbol => quote(symbol, 10, base),
    model({ ASSETUSDT: 'long', OTHERUSDT: 'short' }, calls), () => base);
  assert.equal(calls.length, 1);
  assert.ok(result.portfolio.reserved <= 20);
  assert.ok(result.portfolio.cash >= 80);
  assert.ok(result.positions.ASSETUSDT.account.units > 0);
  assert.ok(result.positions.OTHERUSDT.account.units < 0);
  for (const position of Object.values(result.positions)) {
    assert.ok(position.allocation <= 10);
    assert.ok(Math.abs(position.account.units) * position.account.entryPrice <= position.allocation);
  }
  assert.throws(() => validate({ ...settings, exposure: 11 }), /10%/);
  assert.throws(() => validate({ ...settings, leverage: 2 }), /1 倍/);
});

test('未达单笔净盈利 2U 继续持仓，达到则回收资金，平仓无须模型', async () => {
  const initial = await scanScalp(state(), async symbol => quote(symbol, 10, base),
    model({ ASSETUSDT: 'long', OTHERUSDT: 'skip' }), () => base);
  const second = await scanScalp(initial, async symbol => quote(symbol, symbol === 'ASSETUSDT' ? 12 : 10, base + 60000),
    undefined, () => base + 60000);
  assert.ok(second.positions.ASSETUSDT.account.units > 0);
  const third = await scanScalp(second, async symbol => quote(symbol, symbol === 'ASSETUSDT' ? 12.2 : 10, base + 120000),
    undefined, () => base + 120000);
  assert.equal(third.positions.ASSETUSDT.account.units, 0);
  assert.ok(third.positions.ASSETUSDT.realized >= 2);
  assert.ok(third.portfolio.cash >= 102);
  assert.equal(third.portfolio.reserved, 0);
  assert.ok(third.events.some(item => item.trade?.action === 'close_long'));
  const { tradeNotices } = require('../bot/trade-notice.js');
  assert.match(tradeNotices(initial.events).join('\n'), /模拟开仓[\s\S]*依据/);
  assert.match(tradeNotices(third.events).join('\n'), /模拟平仓[\s\S]*盈利/);
});

test('模型失败、非法方向或交易所最低金额不满足时跳过开仓', async () => {
  const failed = await scanScalp(state(), async symbol => quote(symbol, 10, base), async () => { throw Error('超时'); }, () => base);
  assert.equal(failed.portfolio.cash, 100);
  assert.ok(failed.events.every(item => item.type !== 'fill'));
  const calls = [];
  const minimum = await scanScalp(state(), async symbol => quote(symbol, 10, base,
    { rules: { lot: 1, minQty: 1, minNotional: 20 } }), model({}, calls), () => base);
  assert.equal(calls.length, 0);
  assert.equal(minimum.portfolio.cash, 100);
  assert.throws(() => parseDecisions('{"decisions":[{"symbol":"ASSETUSDT","action":"short","reason":"x"}]}',
    [{ symbol: 'ASSETUSDT' }], 'long'), /方向/);
});

test('单笔最大亏损触发风控平仓', async () => {
  const limited = validate({ ...settings, maxLossUsdt: 1, maxHoldMinutes: 0, dailyLossLimitUsdt: 0, maxDrawdownPct: 0 });
  const first = await scanScalp({ ...state(), settings: limited }, async symbol => quote(symbol, 10, base),
    model({ ASSETUSDT: 'long', OTHERUSDT: 'skip' }), () => base);
  const second = await scanScalp(first, async symbol => quote(symbol, symbol === 'ASSETUSDT' ? 8.8 : 10, base + 60000),
    undefined, () => base + 60000);
  assert.equal(second.positions.ASSETUSDT.account.units, 0);
  assert.ok(second.events.some(item => item.type === 'risk' && /单笔预计亏损/.test(item.message)));
});

test('最长持仓时间触发风控平仓', async () => {
  const limited = validate({ ...settings, maxLossUsdt: 0, maxHoldMinutes: 1, dailyLossLimitUsdt: 0, maxDrawdownPct: 0 });
  const first = await scanScalp({ ...state(), settings: limited }, async symbol => quote(symbol, 10, base),
    model({ ASSETUSDT: 'long', OTHERUSDT: 'skip' }), () => base);
  const second = await scanScalp(first, async symbol => quote(symbol, 10, base + 60000),
    undefined, () => base + 60000);
  assert.equal(second.positions.ASSETUSDT.account.units, 0);
  assert.ok(second.events.some(item => item.type === 'risk' && /最长持仓时间/.test(item.message)));
});

test('单日亏损上限触发组合熔断并暂停机器人', async () => {
  const limited = validate({ ...settings, maxLossUsdt: 0, maxHoldMinutes: 0, dailyLossLimitUsdt: 1, maxDrawdownPct: 0 });
  const first = await scanScalp({ ...state(), settings: limited, running: true }, async symbol => quote(symbol, 10, base),
    model({ ASSETUSDT: 'long', OTHERUSDT: 'skip' }), () => base);
  const second = await scanScalp(first, async symbol => quote(symbol, symbol === 'ASSETUSDT' ? 8.8 : 10, base + 60000),
    undefined, () => base + 60000);
  assert.equal(second.running, false);
  assert.equal(second.risk.halted, true);
  assert.match(second.risk.reason, /单日亏损/);
  assert.equal(second.positions.ASSETUSDT.account.units, 0);
});

test('总权益回撤上限触发组合熔断并暂停机器人', async () => {
  const limited = validate({ ...settings, maxLossUsdt: 0, maxHoldMinutes: 0, dailyLossLimitUsdt: 0, maxDrawdownPct: 1 });
  const first = await scanScalp({ ...state(), settings: limited, running: true }, async symbol => quote(symbol, 10, base),
    model({ ASSETUSDT: 'long', OTHERUSDT: 'skip' }), () => base);
  const second = await scanScalp(first, async symbol => quote(symbol, symbol === 'ASSETUSDT' ? 8.8 : 10, base + 60000),
    undefined, () => base + 60000);
  assert.equal(second.running, false);
  assert.equal(second.risk.halted, true);
  assert.match(second.risk.reason, /总权益回撤/);
  assert.equal(second.positions.ASSETUSDT.account.units, 0);
});

test('空单达到单笔净亏损时只平该币，含双边交易成本且不影响另一仓', async () => {
  const config = validate({ ...settings, maxLossUsdt: 1 });
  const first = await scanScalp({ ...initialState(config), running: true }, async s => quote(s, 10, base),
    model({ ASSETUSDT: 'short', OTHERUSDT: 'long' }), () => base);
  const second = await scanScalp(first, async s => quote(s, s === 'ASSETUSDT' ? 10.99 : 10, base + 60000),
    undefined, () => base + 60000);
  assert.equal(second.running, true);
  assert.equal(second.positions.ASSETUSDT.account.units, 0);
  assert.ok(second.positions.ASSETUSDT.realized < -1);
  assert.ok(second.positions.OTHERUSDT.account.units > 0);
  assert.equal(second.events.filter(e => e.risk === 'max_loss').length, 1);
});

test('组合达限时禁止询问模型和开新仓，单笔先平仍记录熔断', async () => {
  const calls = [];
  const config = validate({ ...settings, maxLossUsdt: 1, dailyLossLimitUsdt: 1 });
  const first = await scanScalp({ ...initialState(config), running: true }, async s => quote(s, 10, base),
    model({ ASSETUSDT: 'long' }), () => base);
  const second = await scanScalp(first, async s => quote(s, s === 'ASSETUSDT' ? 8 : 10, base + 300000),
    model({ OTHERUSDT: 'long' }, calls), () => base + 300000);
  assert.equal(calls.length, 0);
  assert.equal(second.portfolio.reserved, 0);
  assert.equal(second.portfolio.cash, second.portfolio.equity);
  assert.equal(second.events.filter(e => e.risk === 'daily_loss').length, 1);
  assert.equal(second.events.filter(e => e.risk === 'max_loss').length, 1);
  assert.equal(second.running, false);
});

test('共享盘熔断不以重复行情成交，恢复报价后只平剩余仓位', async () => {
  const config = validate({ ...settings, maxLossUsdt: 0, dailyLossLimitUsdt: 1 });
  const first = await scanScalp({ ...initialState(config), running: true }, async s => quote(s, 10, base),
    model({ ASSETUSDT: 'long', OTHERUSDT: 'short' }), () => base);
  const second = await scanScalp(first, async s => s === 'ASSETUSDT' ? quote(s, 8, base + 60000) : quote(s, 9, base),
    undefined, () => base + 60000);
  assert.deepEqual(second.risk.pending, ['OTHERUSDT']);
  assert.equal(second.positions.ASSETUSDT.account.units, 0);
  assert.ok(second.positions.OTHERUSDT.account.units < 0);
  const flat = await scanScalp(second, async s => quote(s, 10, base + 120000), undefined, () => base + 120000);
  assert.equal(flat.running, false);
  assert.equal(flat.risk.pending.length, 0);
  assert.equal(flat.portfolio.reserved, 0);
  assert.equal(flat.events.filter(e => e.risk === 'daily_loss').length, 1);
  assert.ok(Math.abs(flat.portfolio.equity - 100 - flat.portfolio.realized) < 1e-10);
});

test('全市场模式只把筛选后的候选交给模型，并可开非自选币', async () => {
  const config = validate({ ...scalpDefaults });
  assert.equal(config.universe, 'all');
  const board = [
    { symbol: 'BTCUSDT', price: 10, mark: 10, changePct: 1, quoteVolume: 9e6, rules: { lot: 0.001, minQty: 0.001, minNotional: 50 } },
    { symbol: 'MOONUSDT', price: 10, mark: 10, changePct: 8, quoteVolume: 5e6, rules: { lot: 0.001, minQty: 0.001, minNotional: 5 } },
    { symbol: 'THINUSDT', price: 10, mark: 10, changePct: 20, quoteVolume: 100, rules: { lot: 0.001, minQty: 0.001, minNotional: 5 } }
  ];
  assert.deepEqual(pickUniverse(board, board.map(row => row.symbol), new Set(), config, 100, 100), ['MOONUSDT']);
  const quoteFor = async symbol => quote(symbol, 10, base, { changePct: symbol === 'MOONUSDT' ? 8 : 1 });
  quoteFor.list = async () => board.map(row => row.symbol);
  quoteFor.board = async () => board;
  const calls = [];
  const result = await scanScalp(initialState(config), quoteFor, model({ MOONUSDT: 'long' }, calls), () => base);
  assert.deepEqual(calls[0].candidates.map(item => item.symbol), ['MOONUSDT']);
  assert.ok(result.positions.MOONUSDT.account.units > 0);
  assert.equal(result.positions.BTCUSDT, undefined);
  const nextQuote = async symbol => quote(symbol, 10, base + 60000);
  nextQuote.list = quoteFor.list;
  nextQuote.board = quoteFor.board;
  const later = await scanScalp(result, nextQuote, undefined, () => base + 60000);
  assert.ok(later.positions.MOONUSDT.account.units > 0);
});
