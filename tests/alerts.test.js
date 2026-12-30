'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDetector, createMarketMonitor, markets } = require('../bot/qq/alerts');
const { connect } = require('../bot/qq/gateway');

test('全市场滚动5分钟上涨10%触发一次，回落后再次越过阈值可报警', () => {
  const detector = createDetector();
  const symbols = new Set(['AAAUSDT', 'BBBUSD_PERP']);
  const rows = price => [{ symbol: 'AAAUSDT', price }, { symbol: 'DELISTED', price: 999 }];
  for (let i = 0; i < 30; i++) assert.equal(detector.update(markets[0], symbols, rows(100), i * 10000).alerts.length, 0);
  const first = detector.update(markets[0], symbols, rows(110), 300000);
  assert.equal(first.ready, 1);
  assert.equal(first.count, 1);
  assert.equal(first.alerts.length, 1);
  assert.ok(first.alerts[0].change >= 10 - 1e-10);
  assert.equal(detector.update(markets[0], symbols, rows(111), 310000).alerts.length, 0);
  assert.equal(detector.update(markets[0], symbols, rows(109), 320000).alerts.length, 0);
  assert.equal(detector.update(markets[0], symbols, rows(111), 330000).alerts.length, 1);
  assert.equal(detector.update(markets[0], symbols, rows(130), 400000).alerts.length, 0);
});

test('两个市场独立采样，预警交给通知渠道，失败可查', async () => {
  let time = 0;
  const sent = [];
  const monitor = createMarketMonitor({
    autoStart: false, now: () => time,
    request: async url => {
      const coin = url.includes('dapi');
      const symbol = coin ? 'BBBUSD_PERP' : 'AAAUSDT';
      if (url.endsWith('exchangeInfo')) return Response.json({ symbols: [{ symbol, [coin ? 'contractStatus' : 'status']: 'TRADING' }] });
      return Response.json([{ symbol, price: time >= 300000 ? 111 : 100 }]);
    },
    async notify(text) { sent.push(text); }
  });
  for (let i = 0; i <= 30; i++) {
    time = i * 10000;
    await monitor.tick();
  }
  await monitor.flush();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /AAAUSDT.*U本位.*11\.00%/);
  assert.match(sent[0], /BBBUSD_PERP.*币本位.*11\.00%/);
  assert.equal(monitor.snapshot().coverage.reduce((total, item) => total + item.ready, 0), 2);
  assert.equal(monitor.snapshot().delivery, '已发送到绑定群');
  monitor.stop();
});

test('QQ 主动群预警通过官方群接口发送，且不借用被动回复的消息 ID', async t => {
  const sent = [];
  const connection = connect({ appId: '1', appSecret: 'test' }, () => {}, () => {}, {
    Socket: class { close() {} },
    request: async (url, init) => {
      if (url.endsWith('getAppAccessToken')) return Response.json({ access_token: 'token', expires_in: 7200 });
      if (url.endsWith('/gateway')) return Response.json({ url: 'wss://api.bot.qq.com/websocket/' });
      sent.push({ url, body: JSON.parse(init.body) });
      return Response.json({ id: 'sent' });
    }
  });
  t.after(connection);
  await connection.sendGroup('bound_group', '真实行情预警');
  assert.deepEqual(sent, [{ url: 'https://api.bot.qq.com/v2/groups/bound_group/messages', body: { content: '真实行情预警', msg_type: 0 } }]);
  await assert.rejects(connection.sendGroup('bad/group', '预警'), /不可用/);
});
