'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scalpDefaults, initialState, validate } = require('../bot/robot.js');
const { scanScalp, parseDecisions } = require('../bot/scalp.js');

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
