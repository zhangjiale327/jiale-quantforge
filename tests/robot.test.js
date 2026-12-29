'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { initialState, advance, scan, validate } = require('../bot/robot.js');
const { makeChannels, notificationText } = require('../bot/notify.js');

const settings = { ...initialState().settings, fast: 1, slow: 2, lot: 1, slippage: 0, fee: 0 };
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
