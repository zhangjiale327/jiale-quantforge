'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDetector, createMarketMonitor, markets } = require('../bot/qq/alerts');
const { connect } = require('../bot/qq/gateway');

test('全市场滚动5分钟上涨10%触发一次，回落后再次越过阈值可报警', () => {
  const detector = createDetector(10);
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
    autoStart: false, now: () => time, threshold: 10,
    request: async url => {
      const coin = url.includes('dapi');
      const symbol = coin ? 'BBBUSD_PERP' : 'AAAUSDT';
      if (url.endsWith('exchangeInfo')) return Response.json({ symbols: [{ symbol, [coin ? 'contractStatus' : 'status']: 'TRADING' }] });
      return Response.json([{ symbol, price: time >= 300000 ? 111 : 100 }]);
    },
    analyze: async alert => `方向 观望 · ${alert.symbol} 尚待确认`,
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
  assert.match(sent[0], /方向 观望 · AAAUSDT 尚待确认/);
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
  await connection.sendUser('owner_user', '模拟开仓通知');
  assert.deepEqual(sent[1], { url: 'https://api.bot.qq.com/v2/users/owner_user/messages', body: { content: '模拟开仓通知', msg_type: 0 } });
  await assert.rejects(connection.sendGroup('bad/group', '预警'), /不可用/);
  await assert.rejects(connection.sendUser('bad/user', '通知'), /不可用/);
});

test('阈值从 10% 改为 3% 后使用现有滚动样本，告警显示新阈值', () => {
  const detector = createDetector(10);
  const symbols = new Set(['AAAUSDT']);
  for (let i = 0; i < 30; i++) detector.update(markets[0], symbols, [{ symbol:'AAAUSDT', price:100 }], i * 10000);
  assert.equal(detector.update(markets[0], symbols, [{ symbol:'AAAUSDT', price:104 }], 300000).alerts.length, 0);
  detector.setThreshold(3);
  const result = detector.update(markets[0], symbols, [{ symbol:'AAAUSDT', price:104 }], 310000);
  assert.equal(result.alerts.length, 1);
  assert.equal(result.alerts[0].threshold, 3);
  assert.throws(() => detector.setThreshold(-1), /阈值/);
});

test('控制台修改阈值后写入本机设置，重启仍使用该值', t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createBridge } = require('../bot/qq/server');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-alert-settings-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'qq.json');
  fs.writeFileSync(file, JSON.stringify({ appId: '1', appSecret: 'fake', owner: 'owner' }));
  const options = {
    file, gateway: (_binding, _receive, status) => { status('online'); return () => {}; },
    monitorFactory({ threshold }) {
      return { snapshot: () => ({ threshold }), setThreshold(value) { threshold = value; }, stop() {} };
    }
  };
  const bridge = createBridge(options);
  assert.equal(bridge.act('/status').monitor.threshold, 3);
  assert.equal(bridge.act('/monitor-threshold', { threshold: 5.5 }).monitor.threshold, 5.5);
  assert.throws(() => bridge.act('/monitor-threshold', { threshold: 0 }), /阈值/);
  bridge.stop();
  const restarted = createBridge(options);
  assert.equal(restarted.act('/status').monitor.threshold, 5.5);
  restarted.stop();
});

test('群预警基于已收盘 K 线提供方向、防守价和盘口数据，行情缺失时保留基础告警', async () => {
  const { analyzeAlert } = require('../bot/qq/alert-analysis');
  const time = Date.UTC(2026, 11, 30, 8);
  const frames = { '5m': 300000, '15m': 900000, '1h': 3600000, '4h': 14400000, '1d': 86400000 };
  const alert = { symbol: 'AAAUSDT', market: 'U本位', time, price: 130, previousPrice: 125, change: 4, threshold: 3 };
  const request = async address => {
    const url = new URL(address);
    assert.equal(url.searchParams.get('symbol'), alert.symbol);
    if (url.pathname.endsWith('/klines')) {
      const step = frames[url.searchParams.get('interval')];
      const end = Number(url.searchParams.get('endTime')) + 1;
      assert.equal(end, Math.floor(time / step) * step);
      return Response.json(Array.from({ length: 30 }, (_, i) => {
        const start = end - (30 - i) * step;
        return [start, 100 + i, 101 + i, 99 + i, 100 + i, 100, start + step - 1, 0, 0, 60];
      }));
    }
    if (url.pathname.endsWith('/depth')) return Response.json({ T: time, bids: [[129, 6]], asks: [[131, 4]] });
    if (url.pathname.endsWith('/premiumIndex')) return Response.json({
      symbol: alert.symbol, time, markPrice: 129, indexPrice: 128, lastFundingRate: 0.0001
    });
    return new Response('', { status: 503 });
  };
  const analysis = await analyzeAlert(alert, { request, now: () => time });
  assert.match(analysis, /方向 偏多/);
  assert.match(analysis, /多头防线 117/);
  assert.match(analysis, /空头防线 130/);
  assert.match(analysis, /主动买\/卖 60\.0% \/ 40\.0%/);
  assert.match(analysis, /前20档买量占 60\.0%/);
  assert.match(analysis, /资金费率 0\.0100%/);
  assert.match(analysis, /暂无数据/);
  const missing = await analyzeAlert(alert, { request: async () => new Response('', { status: 503 }), now: () => time });
  assert.match(missing, /方向 观望/);
  assert.match(missing, /多空防线 暂无可用价位/);
  assert.doesNotMatch(missing, /多头防线 \d|空头防线 \d/);
});
