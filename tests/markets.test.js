'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { listMarkets } = require('../binance.js');
const { initialState, validate } = require('../bot/robot.js');

test('币安市场目录只显示当前可交易的现货和 USDT 本位永续合约，保留中文交易对', async t => {
  const products = [
    { symbol: 'BTCUSDT', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', isSpotTradingAllowed: true, contractType: 'PERPETUAL' },
    { symbol: '币安人生USDT', baseAsset: '币安人生', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', isSpotTradingAllowed: true, contractType: 'PERPETUAL' },
    { symbol: 'ETHBTC', baseAsset: 'ETH', quoteAsset: 'BTC', status: 'TRADING', isSpotTradingAllowed: true },
    { symbol: 'ETHUSDC', baseAsset: 'ETH', quoteAsset: 'USDC', marginAsset: 'USDC', status: 'TRADING', isSpotTradingAllowed: true, contractType: 'PERPETUAL' },
    { symbol: 'OLDUSDT', baseAsset: 'OLD', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'SETTLING', isSpotTradingAllowed: true, contractType: 'PERPETUAL' },
    { symbol: 'BTCUSDT250627', baseAsset: 'BTC', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', isSpotTradingAllowed: false, contractType: 'CURRENT_QUARTER' }
  ];
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    return Response.json({ symbols: products });
  });
  const spot = await listMarkets('spot');
  const perpetual = await listMarkets('perpetual');
  assert.deepEqual(new Set(spot.map(item => item.symbol)), new Set(['BTCUSDT', '币安人生USDT', 'ETHBTC', 'ETHUSDC']));
  assert.deepEqual(new Set(perpetual.map(item => item.symbol)), new Set(['BTCUSDT', '币安人生USDT']));
  assert.equal(urls[0].hostname, 'data-api.binance.vision');
  assert.equal(urls[1].hostname, 'fapi.binance.com');
  const settings = validate({ ...initialState().settings, symbols: ['币安人生USDT'] });
  assert.deepEqual(settings.symbols, ['币安人生USDT']);
  assert.throws(() => validate({ ...settings, symbols: ['BTC/USDT'] }), /合约代码/);
});
