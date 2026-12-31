'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { initialState, advance, scan, validate, resetState } = require('../bot/robot.js');
const { tradeNotices } = require('../bot/trade-notice.js');
const { makeChannels, notificationText } = require('../bot/notify.js');

const settings = {
  ...initialState().settings, fast: 1, slow: 2, lot: 1, slippage: 0, fee: 0,
  maxLossUsdt: 0, maxHoldMinutes: 0, dailyLossLimitUsdt: 0, maxDrawdownPct: 0
};
const sample = {
  symbol: 'BTCUSDT', time: Date.UTC(2026, 1, 3, 12), price: 100, mark: 100, changePct: 6,
  nextFundingTime: Date.UTC(2026, 1, 3, 16), rules: { lot: 1, minQty: 1, minNotional: 50 },
  bars: [{ date: '2026-02-01', close: 90 }, { date: '2026-02-02', close: 100 }], funding: []
};

test('同一根日线只开仓一次，跨过阈值后要回落才能再提醒', () => {
  const first = advance(settings, undefined, sample);
  assert.deepEqual(first.events.map(event => event.type), ['move', 'signal', 'fill']);
  assert.equal(first.position.account.units, 100);
  const second = advance(settings, JSON.parse(JSON.stringify(first.position)), {
    ...sample, bars: null, time: sample.time + 60000, mark: 101
  });
  assert.deepEqual(second.events, []);
  assert.equal(second.position.account.equity, 10100);
  const third = advance(settings, second.position, { ...sample, bars: null, time: sample.time + 120000, changePct: 4 });
  const fourth = advance(settings, third.position, { ...sample, bars: null, time: sample.time + 180000 });
  assert.deepEqual(fourth.events.map(event => event.type), ['move']);
});

test('新日线反向信号先结算旧仓资金费，再按观察价平多开空', () => {
  const { position } = advance(settings, undefined, sample);
  const next = advance(settings, position, {
    ...sample, time: sample.time + 86400000, price: 95, mark: 95,
    bars: [...sample.bars, { date: '2026-02-03', close: 98 }],
    funding: [{ time: sample.nextFundingTime, price: 100, rate: 0.001 }]
  });
  assert.equal(next.position.funding, -10);
  assert.equal(next.position.account.equity, 9490);
  assert.equal(next.position.account.units, -99);
  assert.deepEqual(next.events.filter(event => event.trade).map(event => event.trade.action), ['close_long', 'open_short']);
});

test('单币行情失败不会中断其他币种扫描，错误代码在启动时被拒绝', async () => {
  const state = initialState({ ...settings, symbols: ['BTCUSDT', 'ETHUSDT'] });
  assert.throws(() => validate({ ...settings, symbols: ['BTCUSDT', 'BTCUSDT'] }), /不同/);
  const result = await scan(state, async () => async symbol => {
    if (symbol === 'BTCUSDT') throw new Error('行情超时');
    return { ...sample, symbol };
  });
  assert.equal(result.errors.BTCUSDT, '行情超时');
  assert.ok(result.positions.ETHUSDT);
});

test('清空账本会丢掉旧仓和盈亏，开平仓通知包含依据、方向、仓位、止盈止损和盈亏', () => {
  const opened = advance(settings, undefined, sample);
  const notices = tradeNotices(opened.events);
  assert.equal(resetState({ ...initialState(settings), positions: { BTCUSDT: opened.position }, running: true }).positions.BTCUSDT, undefined);
  assert.match(notices[0], /模拟开仓/);
  assert.match(notices[0], /BTCUSDT · 开多/);
  assert.match(notices[0], /依据/);
  assert.match(notices[0], /仓位/);
  assert.match(notices[0], /止盈|止损/);
  const closed = advance(settings, opened.position, {
    ...sample, time: sample.time + 86400000, price: 90, mark: 90,
    bars: [...sample.bars, { date: '2026-02-03', close: 80 }]
  });
  const closeNotice = tradeNotices(closed.events).find(text => /模拟平仓/.test(text));
  assert.match(closeNotice, /平多/);
  assert.match(closeNotice, /亏损|盈利/);
});

test('可选通知渠道按钉钉签名和 OneBot 协议生成请求，默认仅保留站内事件', async t => {
  assert.deepEqual(makeChannels({}), []);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body), auth: options.headers.Authorization });
    return Response.json({ errcode: 0, retcode: 0 });
  });
  const channels = makeChannels({
    DINGTALK_WEBHOOK: 'https://oapi.dingtalk.com/robot/send?access_token=example',
    DINGTALK_SECRET: 'example', ONEBOT_URL: 'http://127.0.0.1:5700', ONEBOT_TOKEN: 'example', QQ_GROUP_ID: '12345'
  });
  const text = notificationText(advance(settings, undefined, sample).events);
  for (const channel of channels) await channel.send(text);
  assert.match(requests[0].body.text.content, /BTCUSDT.*上涨 6.00%.*做多/);
  assert.ok(requests[0].url.searchParams.get('sign'));
  assert.equal(requests[1].url.pathname, '/send_group_msg');
  assert.equal(requests[1].body.group_id, 12345);
  assert.equal(requests[1].auth, 'Bearer example');
});

test('策略工厂规则跟随快照运行，达到止损阈值时平仓', () => {
  const conditions = require('../strategies/sma').conditions({ fast: 1, slow: 2 });
  const config = validate({
    ...settings, strategy: 'custom',
    definition: { ...conditions, name: '均线测试', stopLoss: 5, takeProfit: 0, exposure: 50 }
  });
  const first = advance(config, undefined, sample);
  assert.equal(first.position.account.units, 50);
  const next = advance(config, first.position, {
    ...sample, time: sample.time + 86400000, price: 94, mark: 94,
    bars: [...sample.bars, { date: '2026-02-03', close: 95 }]
  });
  assert.equal(next.position.signal.exitReason, 'stopLoss');
  assert.equal(next.position.account.units, 0);
  assert.ok(next.events.some(event => event.message.includes('止损')));
  assert.equal(next.position.account.equity, 9700);
});

test('日线模拟同样执行单笔亏损限制', () => {
  const config = { ...settings, maxLossUsdt: 100, maxHoldMinutes: 0, dailyLossLimitUsdt: 0, maxDrawdownPct: 0 };
  const first = advance(config, undefined, sample);
  const next = advance(config, first.position, {
    ...sample, time: sample.time + 60000, price: 95, mark: 95, bars: null
  });
  assert.equal(next.position.account.units, 0);
  assert.equal(next.position.signal.target, 0);
  assert.match(next.position.reason, /单笔预计亏损/);
  assert.ok(next.events.some(event => event.type === 'risk' && /单笔预计亏损/.test(event.message)));
});

test('旧账本缺少风控字段时按策略补齐默认值', () => {
  const legacy = validate({
    symbols: ['BTCUSDT'], threshold: 5, strategy: 'ai_scalp', fast: 20, slow: 60,
    direction: 'both', leverage: 1, capital: 100, exposure: 10,
    maintenanceRate: 0.5, fee: 5, slippage: 3
  });
  assert.deepEqual(
    [legacy.maxLossUsdt, legacy.maxHoldMinutes, legacy.dailyLossLimitUsdt, legacy.maxDrawdownPct],
    [1, 240, 5, 10]
  );
  assert.throws(() => validate({ ...legacy, maxHoldMinutes: 1.5 }), /最长持仓时间/);
  assert.throws(() => validate({ ...legacy, maxDrawdownPct: 101 }), /总权益回撤上限/);
});

test('风控字段拒绝空值、负数和非有限值，旧配置仍需有效的交易参数', () => {
  assert.throws(() => validate({ ...settings, maxLossUsdt: -1 }), /单笔最大亏损/);
  assert.throws(() => validate({ ...settings, maxLossUsdt: null }), /单笔最大亏损/);
  assert.throws(() => validate({ ...settings, dailyLossLimitUsdt: Infinity }), /单日亏损/);
  assert.throws(() => validate({ ...settings, capital: null }));
  assert.throws(() => validate({}));
  assert.equal(validate(initialState().settings).universe, 'watch');
  assert.equal(require('../bot/robot.js').scalpDefaults.universe, 'all');
});

test('日线最长持仓从首次成交计时，触线不反手，下一轮不会重复记录', () => {
  const config = { ...settings, maxHoldMinutes: 2 };
  const first = advance(config, undefined, sample);
  const next = advance(config, first.position, { ...sample, bars: null, time: sample.time + 119999 });
  assert.equal(next.position.account.units, 100);
  const close = advance(config, next.position, { ...sample, time: sample.time + 120000,
    bars: [...sample.bars, { date: '2026-02-03', close: 95 }] });
  assert.deepEqual(close.events.filter(e => e.trade).map(e => e.trade.action), ['close_long']);
  assert.equal(close.position.signal.target, 0);
  assert.equal(close.events.filter(e => e.risk === 'max_hold').length, 1);
  const after = advance(config, close.position, { ...sample, time: sample.time + 180000, bars: null });
  assert.deepEqual(after.events, []);
});

test('收取资金费后恰好触及单笔限制，当轮只扣一次', () => {
  const config = { ...settings, maxLossUsdt: 10 };
  const first = advance(config, undefined, sample);
  const next = advance(config, first.position, { ...sample, time: sample.nextFundingTime, bars: null,
    funding: [{ time: sample.nextFundingTime, price: 100, rate: 0.001 }] });
  assert.equal(next.position.account.units, 0);
  assert.equal(next.position.account.equity, 9990);
  assert.equal(next.position.funding, -10);
  assert.ok(next.events.some(e => e.risk === 'max_loss'));
});

test('日线组合熔断只记一次，阻止反手，缺行情只重试平仓，换日后可手动恢复', async () => {
  const { startState, restoreState } = require('../bot/robot');
  const config = validate({ ...settings, symbols: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT'], dailyLossLimitUsdt: 100 });
  const first = await scan({ ...initialState(config), running: true },
    async () => async symbol => ({ ...sample, symbol }), undefined, () => sample.time);
  const halt = await scan(first, async () => async symbol => {
    if (symbol === 'SOLUSDT') throw Error('行情中断');
    const price = symbol === 'BTCUSDT' ? 99 : 100;
    return { ...sample, symbol, price, mark: price, time: sample.time + 60000,
      bars: [...sample.bars, { date: '2026-02-03', close: 90 }] };
  }, undefined, () => sample.time + 60000);
  assert.equal(halt.running, false);
  assert.equal(halt.risk.dailyLoss, 100);
  assert.deepEqual(halt.risk.pending, ['SOLUSDT']);
  assert.equal(halt.positions.BTCUSDT.account.units, 0);
  assert.equal(halt.positions.ETHUSDT.account.units, 0);
  assert.equal(halt.events.filter(e => e.trade?.action === 'open_short').length, 0);
  assert.equal(halt.events.filter(e => e.risk === 'daily_loss').length, 1);
  assert.match(notificationText(halt.events), /组合权益 29900.00/);
  assert.throws(() => startState(halt, config, sample.time + 60001), /平仓尚未完成/);
  const tried = [];
  const flat = await scan(restoreState(structuredClone(halt)), async () => async symbol => {
    tried.push(symbol);
    return { ...sample, symbol, time: sample.time + 120000, bars: null };
  }, undefined, () => sample.time + 120000);
  assert.deepEqual(tried, ['SOLUSDT']);
  assert.equal(flat.positions.SOLUSDT.account.units, 0);
  assert.equal(flat.risk.halted, true);
  assert.equal(flat.events.filter(e => e.risk === 'daily_loss').length, 1);
  assert.throws(() => startState(flat, config, sample.time + 180000), /08:00/);
  const { next } = startState(flat, config, sample.time + 86400000);
  assert.equal(next.risk.dailyLoss, 0);
  assert.equal(next.risk.peakEquity, 30000);
  assert.equal(next.risk.dayStartEquity, 29900);
  assert.equal(next.risk.halted, false);
  assert.equal(next.running, true);
});

test('换日保留权益峰值和首轮浮亏，回撤按峰值计算，手动恢复不清除当日亏损', async () => {
  const { startState } = require('../bot/robot');
  const config = validate({ ...settings, symbols: ['BTCUSDT'], maxDrawdownPct: 10 });
  const midnight = Date.UTC(2026, 1, 4);
  const tick = (state, price, time) => scan(state, async () => async () =>
    ({ ...sample, price, mark: price, time, bars: state.lastScan ? null : sample.bars }), undefined, () => time);
  const first = await tick({ ...initialState(config), running: true }, 100, sample.time);
  const peak = await tick(first, 120, midnight - 60000);
  const { next: resumed, changed } = startState({ ...peak, running: false }, { ...config, maxHoldMinutes: 1440 }, midnight - 1);
  assert.equal(changed, false);
  assert.equal(resumed.positions.BTCUSDT.openedAt, sample.time);
  const halt = await tick(resumed, 108, midnight);
  assert.equal(halt.risk.code, 'drawdown');
  assert.equal(halt.risk.drawdownPct, 10);
  assert.equal(halt.risk.dailyLoss, 1200);
  assert.equal(halt.positions.BTCUSDT.account.units, 0);
  const { next } = startState(halt, config, midnight + 60000);
  assert.equal(next.risk.peakEquity, 10800);
  assert.equal(next.risk.dailyLoss, 1200);
  assert.equal(next.risk.drawdownPct, 0);
});

test('迁移旧账本时从开仓成交恢复开始时间和单笔本金，组合从当前权益开始', () => {
  const { restoreState } = require('../bot/robot');
  const first = advance(settings, undefined, sample);
  const saved = initialState({ ...settings, symbols: [sample.symbol] });
  const { position } = advance(settings, first.position, { ...sample, time: sample.time + 60000, mark: 99, bars: null });
  saved.positions[sample.symbol] = position;
  saved.events = first.events;
  delete saved.risk;
  delete position.openedAt;
  delete position.tradeStartEquity;
  const restored = restoreState(saved);
  assert.equal(restored.positions.BTCUSDT.openedAt, sample.time);
  assert.equal(restored.positions.BTCUSDT.tradeStartEquity, 10000);
  assert.equal(restored.risk.peakEquity, 9900);
});
