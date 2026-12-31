'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const api = require('../market-data');
const { createQuery } = require('../bot/qq/market');
const { createCommands } = require('../bot/qq/commands');

const now = Date.now();
const [a, b, c] = api.defaults;
const entry = { coin: 'BTC', szi: '1.2', entryPx: '95', positionValue: '120',
  liquidationPx: '85', leverage: { value: 4 }, unrealizedPnl: '6' };
const sample = { time: now, assetPositions: [{ position: entry }] };
const long = api.readWallet(a, sample).positions[0];
const short = { ...long, wallet: b, size: -1, entry: 99, liquidation: null, value: 100 };
const walletData = { total: 3, wallets: [a, b], positions: [long, short], time: now };

test('代码与地址校验、去重，拒绝注入参数和非法地址', () => {
  assert.equal(api.symbol('btc/usdt'), 'BTCUSDT');
  assert.equal(api.symbol('eth'), 'ETHUSDT');
  assert.equal(api.symbol('1000PEPE'), '1000PEPEUSDT');
  assert.throws(() => api.symbol('BTC?foo'));
  assert.throws(() => api.symbol('USDT'));
  assert.equal(api.addresses(api.defaults.join(',')).length, 24);
  assert.deepEqual(api.addresses(a + ', ' + a.toUpperCase()), [a]);
  assert.throws(() => api.addresses(a + ', 123'));
});

test('开仓与清算分组保留多空数量和钱包数，排除缺少清算价的持仓', () => {
  const rows = api.buckets([long, short, { ...long, entry: 100 }], 'entry', 10);
  assert.equal(rows[0].low, 100);
  assert.deepEqual(rows[1], { low: 90, high: 100, longs: 1, shorts: 1, long: 120, short: 100, longQty: 1.2, shortQty: 1 });
  assert.equal(api.buckets([long, short], 'liquidation', 10).length, 1);
  assert.equal(api.buckets([{ ...long, entry: 0.3 }], 'entry', 0.1)[0].low, 0.3);
  assert.equal(api.priceStep(48000), 500);
  assert.equal(api.select(walletData, 'ETH').length, 0);
  assert.equal(api.select(walletData, 'BTC').length, 2);
  for (const liquidationPx of [null, '', '0', 'bad']) {
    assert.equal(api.readWallet(a, { time: now, assetPositions: [{ position: { ...entry, liquidationPx } }] }).positions[0].liquidation, null);
  }
});

test('部分钱包失败时显示覆盖率，不把失败或新样本当作平仓或开仓', async t => {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { user, type } = JSON.parse(init.body);
    assert.equal(type, 'clearinghouseState');
    assert.equal(url, 'https://api.hyperliquid.xyz/info');
    if (user === b) return new Response('', { status: 429 });
    return Response.json(sample);
  });
  const result = await api.sample([a, b, c]);
  assert.equal(result.total, 3);
  assert.equal(result.limited, true);
  assert.deepEqual(result.wallets.sort(), [a, c].sort());
  assert.deepEqual(api.changes(walletData, result, 'BTC'), []);
  assert.equal(api.changes(walletData, { wallets: [a, b], positions: [short] }, 'BTC')[0].label, '平仓');
  assert.equal(api.changes(walletData, { wallets: [a], positions: [{ ...long, size: -1 }] }, 'BTC')[0].label, '反手');
});

test('币安按时间整理持仓量，处理单接口错误，深度按价格累计，异动不混淆金额和数量', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url.searchParams.get('symbol'), 'BTCUSDT');
    assert.equal(url.origin, 'https://fapi.binance.com');
    if (url.pathname.endsWith('openInterestHist')) return Response.json([
      { timestamp: now, sumOpenInterest: '103', sumOpenInterestValue: '500' },
      { timestamp: now - 3600000, sumOpenInterest: '100', sumOpenInterestValue: '500' }
    ]);
    if (url.pathname.endsWith('takerlongshortRatio')) return Response.json([{ timestamp: now, buyVol: '1', sellVol: '3' }]);
    if (url.pathname.endsWith('depth')) return Response.json({ bids: [[95, 2], [97, 4]], asks: [[102, 1]], T: now });
    if (url.pathname.endsWith('premiumIndex')) return new Response('', { status: 451 });
    if (url.pathname.endsWith('ticker/24hr')) return Response.json({
      lastPrice: '100', priceChangePercent: '1.5', volume: '12', quoteVolume: '1200',
      highPrice: '110', lowPrice: '90', closeTime: now
    });
    if (url.pathname.endsWith('openInterest')) return Response.json({ openInterest: '12', time: now });
    return Response.json([{ timestamp: now, longAccount: '0.4', shortAccount: '0.6' }]);
  });
  const data = await api.binance('BTC');
  assert.deepEqual(Object.keys(data.errors), ['price']);
  assert.equal(data.ticker.last, 100);
  assert.equal(data.ticker.quote, 1200);
  assert.equal(data.positions[0].long, 0.4);
  assert.equal(data.book.bids[0].price, 97);
  assert.equal(data.book.bids[1].total, 6);
  assert.equal(Math.round(api.oiChange(data.oi, 1)), 3);
  assert.equal(api.oiChange(data.oi, 24), null);
  assert.equal(api.imbalance(data.flow), 0.25);
  assert.equal(api.alerts(data).length, 2);
});

test('QQ 仅授权用户可查，市场指令复用默认钱包缓存且不触发模拟盘操作', async () => {
  let reads = 0, paperCalls = 0;
  const market = createQuery({
    sample: async () => { reads++; return walletData; },
    binance: async pair => ({ pair, global: [{ time: now, long: 0.4, short: 0.6 }] })
  }, Date.now, async () => null);
  const commands = createCommands({ owner: 'owner' }, () => {}, { market, robot: async () => { paperCalls++; } });
  async function query(content, sender = 'owner') {
    let reply;
    const payload = { id: content, timestamp: new Date().toISOString(), content, author: { user_openid: sender } };
    await commands.receive('C2C_MESSAGE_CREATE', payload, (_, msg) => { reply = msg; });
    return reply;
  }
  assert.equal(await query('BTC 巨鲸', 'outsider'), undefined);
  assert.equal(reads, 0);
  assert.match(await query('BTC 巨鲸'), /样本 2\/3/);
  assert.match(await query('BTC 持仓分布'), /按开仓价/);
  assert.match(await query('BTC清算地图'), /缺失清算价 1/);
  assert.match(await query('ETH 清算热力图'), /未发现/);
  assert.match(await query('btc 多空比'), /40.00%/);
  assert.match(await query('SOL 挂单'), /订单簿暂不可用/);
  assert.match(await query('ETH 市场分析'), /ETHUSDT/);
  assert.equal(reads, 1);
  assert.equal(paperCalls, 0);
});
