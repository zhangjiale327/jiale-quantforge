'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { create, ttl } = require('../market-cache');
const intel = require('../market-data');
const { marketRequest } = require('../bot/market-service');
const { createQuery, createLocalQuery } = require('../bot/qq/market');
const { load, futuresFeed, listMarkets } = require('../binance');
const { loadInputs } = require('../bot/entry');
const { createMarketMonitor } = require('../bot/qq/alerts');

test('行情缓存按请求开始时间过期，命中不续期，按最近使用淘汰并隔离修改', async () => {
  let now = 100, calls = 0;
  const cache = create({ now: () => now, maxEntries: 2 });
  const read = key => cache.get(key, 1000, () => ({ bars: [{ close: ++calls }] }));
  (await read('BTC')).bars[0].close = 99;
  now += 999;
  await read('ETH');
  assert.equal((await read('BTC')).bars[0].close, 1);
  await read('SOL');
  assert.equal(cache.stats().evicted, 1);
  assert.equal((await read('ETH')).bars[0].close, 4);
  now++;
  assert.equal((await read('ETH')).bars[0].close, 4);
  now += 999;
  assert.equal((await read('ETH')).bars[0].close, 5);
  assert.equal(cache.stats().size, 2);
});

test('并发请求合并，单个读者退出不影响其他人，所有人退出后丢弃迟到的旧结果', async () => {
  const cache = create();
  const pending = Promise.withResolvers();
  let upstream;
  const a = new AbortController(), b = new AbortController();
  const first = cache.get('BTC', ttl.quote, signal => {
    upstream = signal;
    return pending.promise;
  }, { signal: a.signal });
  const second = cache.get('BTC', ttl.quote, assert.fail, { signal: b.signal });
  a.abort();
  await assert.rejects(first, { name: 'AbortError' });
  assert.equal(upstream.aborted, false);
  b.abort();
  await assert.rejects(second, { name: 'AbortError' });
  assert.equal(upstream.aborted, true);
  assert.equal(cache.stats().pending, 0);
  assert.equal(await cache.get('BTC', ttl.quote, () => 2), 2);
  pending.resolve(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await cache.get('BTC', ttl.quote, assert.fail), 2);
  await assert.rejects(cache.get('BTC', ttl.quote, assert.fail, { signal: a.signal }), { name: 'AbortError' });
  assert.equal(cache.stats().joined, 1);
});

test('强制刷新和过期后失败均不回退旧值，随后可立即重试', async () => {
  let now = 0;
  const cache = create({ now: () => now });
  const fail = () => { throw new Error('断线'); };
  await cache.get('BTC', 10, () => 1);
  await assert.rejects(cache.get('BTC', 10, fail, { force: true }), /断线/);
  assert.equal(await cache.get('BTC', 10, () => 2), 2);
  now = 10;
  await assert.rejects(cache.get('BTC', 10, fail), /断线/);
  assert.equal(await cache.get('BTC', 10, () => 3), 3);
});

function binanceReply(url) {
  const time = Date.now();
  if (url.pathname.endsWith('/premiumIndex')) return { markPrice: 100, lastFundingRate: 0, time };
  if (url.pathname.endsWith('/depth')) return { bids: [[99, 1]], asks: [[101, 1]], T: time };
  if (url.pathname.endsWith('/openInterest')) return { openInterest: 10, time };
  if (url.pathname.endsWith('/openInterestHist')) return [{ sumOpenInterest: 1, sumOpenInterestValue: 100, timestamp: time }];
  if (url.pathname.endsWith('/ticker/24hr')) return {
    lastPrice: 100, volume: 20, quoteVolume: 2000, priceChangePercent: 1, highPrice: 105, lowPrice: 90, closeTime: time
  };
  if (url.pathname.endsWith('/takerlongshortRatio')) return [{ buyVol: 1, sellVol: 2, timestamp: time }];
  return [{ longAccount: 0.4, shortAccount: 0.6, timestamp: time }];
}

test('本机网页、QQ 和助手合并相同币种的请求，切换币种后可复用，手动刷新重新取数', async t => {
  const counts = new Map();
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'http://127.0.0.1:8768/api/market') {
      assert.equal(init.headers.Origin, 'http://127.0.0.1:8768');
      return Response.json(await marketRequest(JSON.parse(init.body), init.signal));
    }
    counts.set(url.href, 1 + (counts.get(url.href) || 0));
    return Response.json(binanceReply(url));
  });
  const direct = createQuery(), qq = createLocalQuery();
  const [site, text, book] = await Promise.all([
    marketRequest({ type: 'binance', pair: 'btc/usdt' }), qq('BTC', '多空比'), direct('BTCUSDT', '挂单')
  ]);
  assert.deepEqual(site.errors, {});
  assert.match(text, /40.00%/);
  assert.match(book, /买 99 × 1/);
  await qq('ETH', '挂单');
  await qq('BTC', '挂单');
  assert.ok(counts.size >= 16);
  assert.ok([...counts.values()].every(n => n === 1));
  await marketRequest({ type: 'binance', pair: 'BTC', force: true });
  for (const [url, count] of counts) assert.equal(count, url.includes('BTCUSDT') ? 2 : 1);
  await assert.rejects(marketRequest({ type: 'query', pair: 'BTC', mode: '暂停模拟盘' }), /不支持/);
  await assert.rejects(marketRequest({ type: 'binance', pair: 'BTC?url=foo' }), /币种/);
});

test('本机服务停用时 QQ 可独立查询，币安失败或格式错误的指标单独重试', async t => {
  let price = 0, book = 0, oi = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (typeof url === 'string') throw new TypeError('offline');
    if (url.pathname.endsWith('/premiumIndex') && ++price === 1) return new Response('', { status: 429 });
    if (url.pathname.endsWith('/depth') && ++book === 1) return Response.json({ bids: [] });
    if (url.pathname.endsWith('/openInterest')) oi++;
    return Response.json(binanceReply(url));
  });
  const qq = createLocalQuery();
  assert.match(await qq('SOL', '挂单'), /暂不可用/);
  assert.match(await qq('SOL', '挂单'), /买 99 × 1/);
  assert.deepEqual([price, book, oi], [2, 2, 1]);
});

test('钱包按规范化名单隔离并合并并发采样，部分失败不会冻结为完整样本', async t => {
  const [a, b, c] = intel.defaults;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls++;
    if (JSON.parse(init.body).user === c && calls === 3) return new Response('', { status: 429 });
    return Response.json({ assetPositions: [], time: Date.now() });
  });
  await Promise.all([intel.sample([a, b]), intel.sample([b, a.toUpperCase(), b])]);
  assert.equal(calls, 2);
  assert.equal((await intel.sample([c])).limited, true);
  assert.deepEqual((await intel.sample([c])).wallets, [c]);
  assert.equal(calls, 4);
  assert.equal((await intel.sample([b, a])).total, 2);
  assert.equal(calls, 4);
  await intel.sample([a, b], undefined, { force: true });
  assert.equal(calls, 6);
});

const hour = 3600000, day = 24 * hour;
const product = {
  symbol: 'LINKUSDT', status: 'TRADING', quoteAsset: 'USDT', marginAsset: 'USDT', contractType: 'PERPETUAL',
  isSpotTradingAllowed: true, filters: [
    { filterType: 'PRICE_FILTER', tickSize: '0.01' },
    { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
    { filterType: 'MIN_NOTIONAL', notional: '5' }
  ]
};

test('合约目录与分析共用，闭合小时线不缓存缺口，整点后使用新的收盘边界', async t => {
  let catalogs = 0, hours = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('/exchangeInfo')) {
      catalogs++;
      return Response.json({ symbols: [product] });
    }
    if (url.searchParams.get('interval') !== '1h') return Response.json([]);
    const end = Number(url.searchParams.get('endTime'));
    const rows = Array.from({ length: 60 }, (_, i) => {
      const close = end - (59 - i) * hour;
      return [close - hour + 1, 99, 101, 98, 100, 1, close];
    });
    return Response.json(++hours === 1 ? rows.slice(1) : rows);
  });
  const until = Math.floor(Date.now() / hour) * hour;
  await listMarkets('perpetual');
  const read = async time => (await loadInputs(product.symbol, time)).rows;
  assert.equal((await read(until)).length, 59);
  assert.equal((await read(until)).length, 60);
  assert.equal((await read(until + hour - 1)).at(-1)[6], until - 1);
  assert.equal((await read(until + hour)).at(-1)[6], until + hour - 1);
  assert.deepEqual([catalogs, hours], [1, 3]);
});

test('回测只缓存校验通过的历史，调用者修改 K 线不影响下一次回测', async t => {
  let calls = 0;
  const start = Date.UTC(2025, 0, 1);
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.pathname.endsWith('/exchangeInfo')) return Response.json({ symbols: [product] });
    const rows = [start, start + day, start + 2 * day].map(ts => [ts, 99, 101, 98, 100, 1, ts + day - 1]);
    return Response.json(++calls === 1 ? rows.slice(0, 2) : rows);
  });
  const params = { symbol: product.symbol, start: '2025-01-01', end: '2025-01-03' };
  await assert.rejects(load(params), /只返回到/);
  (await load(params)).bars[0].close = 0;
  assert.equal((await load(params)).bars[0].close, 100);
  assert.equal(calls, 2);
});

test('模拟盘实时成交和标记价不读分析缓存，预警每轮取价且区分两种合约目录', async t => {
  let marks = 0, prices = 0, times = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const time = Date.now(), symbol = product.symbol;
    if (url.pathname.endsWith('/time')) { times++; return Response.json({ serverTime: time }); }
    if (url.pathname.endsWith('/exchangeInfo')) return Response.json({ symbols: [product] });
    if (url.pathname.endsWith('/premiumIndex')) return Response.json({
      symbol, markPrice: 100 + ++marks, lastFundingRate: 0, time, nextFundingTime: time + hour
    });
    if (url.pathname.endsWith('/ticker/24hr')) return Response.json({
      ...binanceReply(url), symbol, lastPrice: 100 + ++prices
    });
    return Response.json(binanceReply(url));
  });
  const analysis = await intel.binance(product.symbol);
  assert.equal(analysis.price.mark, 101);
  const researchPrices = prices;
  for (const mark of [102, 103]) {
    const snapshot = await futuresFeed();
    const data = await snapshot(product.symbol, { account: { units: 1 } }, { intraday: true });
    assert.equal(data.mark, mark);
    assert.equal(data.price, researchPrices + mark - 1);
  }
  assert.equal(times, 2);
  assert.equal(prices, researchPrices + 2);
  const feed = await futuresFeed();
  assert.deepEqual(feed.list(), [product.symbol]);
  t.mock.method(globalThis, 'fetch', async url => {
    const time = Date.now();
    if (url.pathname.endsWith('/time')) return Response.json({ serverTime: time });
    if (url.pathname.endsWith('/exchangeInfo')) return Response.json({ symbols: [product] });
    if (url.pathname.endsWith('/premiumIndex') && !url.searchParams.get('symbol')) {
      return Response.json([{ symbol: product.symbol, markPrice: '100', time, nextFundingTime: time + hour }]);
    }
    if (url.pathname.endsWith('/ticker/24hr') && !url.searchParams.get('symbol')) {
      return Response.json([{ symbol: product.symbol, lastPrice: '100', priceChangePercent: '2.5', quoteVolume: '2000000' }]);
    }
    return Response.json({});
  });
  const boardFeed = await futuresFeed();
  const board = await boardFeed.board();
  assert.equal(board[0].symbol, product.symbol);
  assert.equal(board[0].quoteVolume, 2000000);
  assert.equal(board[0].rules.minNotional, 5);
  const calls = new Map();
  let now = 0;
  const monitor = createMarketMonitor({ autoStart: false, now: () => now, request: async url => {
    calls.set(url, 1 + (calls.get(url) || 0));
    return Response.json(url.endsWith('/exchangeInfo') ? { symbols: [product] } : [{ symbol: product.symbol, price: 99 }]);
  } });
  for (now of [0, 10000, 300000]) await monitor.tick();
  for (const [url, count] of calls) assert.equal(count, url.endsWith('/exchangeInfo') ? 2 : 3);
  assert.equal(calls.size, 4);
  monitor.stop();
});

test('一位查询者取消后，另一位仍能收到并复用相同请求的结果', async () => {
  const cache = create();
  const controller = new AbortController();
  const a = cache.get('ETH', 1000, signal => {
    signal.throwIfAborted();
    return [1];
  }, { signal: controller.signal });
  const b = cache.get('ETH', 1000, assert.fail);
  controller.abort();
  await assert.rejects(a, { name: 'AbortError' });
  assert.deepEqual(await b, [1]);
  assert.deepEqual(await cache.get('ETH', 1000, assert.fail), [1]);
});

test('重复查看巨鲸不覆盖上次变仓记录，超过一分钟重新采样', async () => {
  let now = Date.now(), samples = 0;
  const wallet = intel.defaults[0];
  const query = createQuery({ sample: async () => ({
    wallets: [wallet], total: 1, time: now,
    positions: [{ wallet, coin: 'BTC', size: ++samples, value: 100, entry: 10 }]
  }) }, () => now);
  assert.doesNotMatch(await query('BTC', '巨鲸'), /变仓/);
  now += 60000;
  assert.match(await query('BTC', '巨鲸'), /1 个钱包变仓/);
  now += 59999;
  assert.match(await query('BTC', '巨鲸'), /1 个钱包变仓/);
  assert.equal(samples, 2);
});
