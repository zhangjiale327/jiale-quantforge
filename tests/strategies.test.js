'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../engine');
const rules = require('../strategies/rules');

function series(prices) {
  return prices.map((close, index) => ({
    date: new Date(Date.UTC(2025, 0, index + 1)).toISOString().slice(0, 10),
    open: close, high: close, low: close, close
  }));
}

const settings = {
  start: '2025-01-01', end: '2025-12-31', capital: 1000, exposure: 100,
  fee: 0, slippage: 0, lot: 1, periods: 365
};
const always = { indicator: 'priceSma', period: 1, operator: 'gte' };
const never = { ...always, operator: 'gt' };

function custom(overrides = {}) {
  return {
    name: '测试', entry: { match: 'all', rules: [always] }, exit: { match: 'all', rules: [never] },
    exposure: 20, stopLoss: 0, takeProfit: 0, ...overrides
  };
}

function simulate(bars, definition) {
  return engine.run(bars, { ...settings, strategy: 'custom', definition });
}

test('内置策略与工厂模板的逐笔成交和权益一致', () => {
  const bars = engine.demoBars();
  for (const strategy of ['sma', 'breakout']) {
    const params = { fast: 5, slow: 20 };
    const template = engine.STRATEGIES[strategy].conditions(params);
    const original = engine.run(bars, { ...settings, strategy, ...params });
    const copy = simulate(bars, custom({ ...template, exposure: 100 }));
    assert.ok(copy.trades.length > 0);
    assert.deepEqual(copy.trades, original.trades);
    assert.deepEqual(copy.curve, original.curve);
  }
});

test('RSI 预热后才可触发，全部与任一分别求值，信号次日成交', () => {
  const bars = series([100, 95, 90, 89, 105, 106]);
  const oversold = { indicator: 'rsi', period: 2, operator: 'lt', value: 30 };
  const exit = { match: 'all', rules: [{ ...oversold, operator: 'up', value: 70 }] };
  const entry = { match: 'all', rules: [oversold, never] };
  assert.equal(simulate(bars, custom({ entry, exit })).trades.length, 0);
  const report = simulate(bars, custom({ entry: { ...entry, match: 'any' }, exit }));
  assert.deepEqual(report.trades.map(item => [item.signalDate, item.date, item.side]), [
    ['2025-01-03', '2025-01-04', 'buy'],
    ['2025-01-05', '2025-01-06', 'sell']
  ]);
  assert.equal(report.trades[0].units, 2);
  assert.equal(report.config.exposure, 20);
});

test('前高排除当日，EMA 和 MACD 交叉要求两日指标均已就绪', () => {
  const bars = series([10, 10, 10, 10, 11, 10]);
  const conditions = [
    { indicator: 'high', period: 3, operator: 'gt' },
    { indicator: 'priceEma', period: 3, operator: 'up' },
    { indicator: 'ema', fast: 2, slow: 3, operator: 'up' },
    { indicator: 'macd', fast: 2, slow: 3, signal: 2, operator: 'up' }
  ];
  for (const rule of conditions) {
    const report = simulate(bars, custom({ entry: { match: 'all', rules: [rule] } }));
    assert.equal(report.trades[0].signalDate, '2025-01-05');
    assert.equal(report.trades[0].date, '2025-01-06');
  }
  const early = series([10, 10, 10, 11, 12]);
  const definition = custom({ entry: { match: 'all', rules: [conditions[3]] } });
  assert.equal(simulate(early, definition).trades.length, 0);
});

test('触及止盈或止损时用下一根开盘成交，覆盖跳空和临界价格', () => {
  for (const [reason, close] of [['takeProfit', 110], ['stopLoss', 97]]) {
    const bars = series([100, 100, close, 95]);
    const report = simulate(bars, custom({ takeProfit: 10, stopLoss: 3 }));
    assert.equal(report.trades[1].exitReason, reason);
    assert.equal(report.trades[1].price, 95);
    assert.equal(report.trades[1].date, '2025-01-04');
    assert.equal(report.metrics.finalEquity, 990);
    assert.equal(simulate(bars.slice(0, 3), custom({ takeProfit: 10, stopLoss: 3 })).trades.length, 1);
  }
});

test('拒绝未知指标、空条件、非法组合与无效仓位', () => {
  for (const invalid of [
    { entry: { match: 'all', rules: [] } },
    { exit: { match: 'any', rules: [{ ...always, indicator: 'constructor' }] } },
    { entry: { match: 'all', rules: [{ indicator: 'sma', fast: 5, slow: 4, operator: 'gt' }] } },
    { stopLoss: 100 }, { exposure: 0 }
  ]) assert.throws(() => rules.validate(custom(invalid)));
});

test('多空切换复用模板，合约空头按反向价格变动触发止盈', () => {
  const market = { ...settings, market: 'perpetual', leverage: 2, maintenanceRate: 0.5, direction: 'both' };
  const bars = series([100, 100, 90, 95]).map(bar => ({ ...bar, mark: { ...bar }, funding: [] }));
  const definition = custom({
    entry: { match: 'all', rules: [never] },
    shortEntry: { match: 'all', rules: [always] },
    shortExit: { match: 'all', rules: [never] },
    takeProfit: 10
  });
  const report = engine.run(bars, { ...market, strategy: 'custom', definition });
  assert.deepEqual(report.trades.map(trade => trade.action), ['open_short', 'close_short']);
  assert.equal(report.trades[1].exitReason, 'takeProfit');
  assert.equal(report.metrics.finalEquity, 1020);
  const conflict = { ...definition, entry: definition.shortEntry };
  assert.equal(engine.run(bars, { ...market, strategy: 'custom', definition: conflict }).trades.length, 0);
  const history = engine.demoBars(true);
  for (const strategy of ['sma', 'breakout']) {
    const params = { fast: 5, slow: 20 };
    const conditions = engine.STRATEGIES[strategy].conditions(params);
    const original = engine.run(history, { ...market, strategy, ...params });
    const copy = engine.run(history, {
      ...market, strategy: 'custom', definition: custom({ ...conditions, exposure: 100 })
    });
    assert.deepEqual(copy.trades, original.trades);
    assert.deepEqual(copy.curve, original.curve);
  }
});
