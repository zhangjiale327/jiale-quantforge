'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('../engine.js');

const perpetual = {
  market: 'perpetual', direction: 'long', leverage: 2, maintenanceRate: 0.5,
  strategy: 'hold', start: '2025-01-01', end: '2025-01-04',
  capital: 1000, exposure: 100, lot: 1, minQty: 1, minNotional: 5,
  fee: 0, slippage: 0, periods: 365
};

function candle(day, close = 100) {
  const date = '2025-01-0' + day;
  const prices = { open: 100, high: Math.max(100, close), low: Math.min(100, close), close };
  return { date, ...prices, mark: { ...prices }, funding: [] };
}

test('资金费按结算时的持仓方向收付，盈亏按标记收盘价计算', () => {
  const bars = [candle(1), candle(2, 107)];
  bars[0].funding = [
    { time: Date.UTC(2025, 0, 1), rate: 0.01, price: 100 },
    { time: Date.UTC(2025, 0, 1, 8), rate: 0.001, price: 100 }
  ];
  bars[1].funding = [{ time: Date.UTC(2025, 0, 2), rate: 0.002, price: 100 }];
  bars[1].mark.close = 105;

  // 首日零点仍空仓。20 单位仓位的两次资金费分别为 2 和 4，浮盈亏为 ±100。
  const long = run(bars, perpetual);
  const short = run(bars, { ...perpetual, direction: 'short' });
  assert.equal(long.metrics.funding, -6);
  assert.equal(short.metrics.funding, 6);
  assert.equal(long.metrics.finalEquity, 1094);
  assert.equal(short.metrics.finalEquity, 906);
  assert.equal(short.curve[1].units, -20);
  assert.equal(short.baseline.finalEquity, 1047);
});

test('均线反转在次日先平后开，零点资金费按旧仓结算', () => {
  const bars = [candle(1), candle(2, 110), candle(3, 90), candle(4, 90)];
  bars[3].funding = [{ time: Date.UTC(2025, 0, 4), rate: 0.001, price: 100 }];
  const result = run(bars, { ...perpetual, strategy: 'sma', fast: 1, slow: 2, direction: 'both' });

  // 旧多仓支付 2 USDT 后剩余权益 998，2 倍杠杆按步长向下取整为 19。
  assert.deepEqual(result.trades.map(t => [t.date, t.action, t.units]), [
    ['2025-01-03', 'open_long', 20],
    ['2025-01-04', 'close_long', 20],
    ['2025-01-04', 'open_short', 19]
  ]);
  assert.equal(result.metrics.funding, -2);
  assert.equal(result.metrics.finalEquity, 1188);
});

test('标记价盘中触及维持保证金时强平，即使当日收盘已恢复', () => {
  const bars = [candle(1), candle(2)];
  bars[1].mark.low = 90.3;
  // 10 倍多头剩余权益 30，低于该价位所需的维持保证金 45.15。
  const result = run(bars, { ...perpetual, leverage: 10 });
  assert.equal(result.metrics.liquidations, 1);
  assert.equal(result.trades.at(-1).action, 'liquidate_long');
  assert.equal(result.curve.at(-1).units, 0);
  assert.equal(result.baseline.finalEquity, 1000);
});

test('旧版现货配置可直接使用，只按现货收盘价估值', () => {
  const bars = [candle(1), candle(2, 110)];
  bars[1].mark.close = 105;
  bars[1].funding = [{ time: Date.UTC(2025, 0, 2), rate: 0.01, price: 100 }];
  const result = run(bars, {
    strategy: 'hold', start: bars[0].date, end: bars[1].date,
    capital: 1000, exposure: 100, lot: 1, fee: 0, slippage: 0, periods: 365
  });
  assert.equal(result.trades[0].units, 10);
  assert.equal(result.metrics.finalEquity, 1100);
});

test('空头开仓卖出、平仓买入，滑点和手续费分别按成交方向计入', () => {
  const bars = [candle(1), candle(2, 90), candle(3, 110), candle(4)];
  const result = run(bars, {
    ...perpetual, direction: 'short', strategy: 'sma', fast: 1, slow: 2,
    fee: 100, slippage: 100
  });

  // 每单位开仓预算为 99 × (0.5 + 0.01)，成交 19 单位。价差和双边手续费各损失 38。
  assert.deepEqual(result.trades.map(t => [t.action, t.price, t.units]), [
    ['open_short', 99, 19],
    ['close_short', 101, 19]
  ]);
  assert.equal(result.metrics.fees, 38);
  assert.equal(result.metrics.finalEquity, 924);
});

test('空头遇标记价向上跳空按开盘价强平，权益归零后收益指标仍有效', () => {
  const bars = [candle(1), candle(2), candle(3)];
  bars[1].mark = { open: 112, high: 115, low: 98, close: 100 };
  const result = run(bars, { ...perpetual, direction: 'short', leverage: 10 });
  assert.equal(result.trades[1].action, 'liquidate_short');
  assert.equal(result.trades[1].price, 112);
  assert.equal(result.metrics.totalReturn, -1);
  assert.equal(result.metrics.maxDrawdown, -1);
  assert.ok(Number.isFinite(result.metrics.sharpe));
});

test('刚好达到最小名义金额时成交，少一个步长则跳过', () => {
  const bars = [candle(1), candle(2)];
  const config = { ...perpetual, leverage: 1, capital: 70, lot: 0.1, minQty: 0.1, minNotional: 70 };
  const exact = run(bars, config);
  assert.equal(exact.trades.length, 1);
  assert.equal(exact.trades[0].units, 0.7);

  const below = run(bars, { ...config, capital: 69.99 });
  assert.equal(below.trades.length, 0);
  assert.equal(below.metrics.skippedEntries, 1);
});
