'use strict';

// Shared by the static site and the QQ service. No trading credentials or order APIs.
const MarketIntel = (() => {
  const { shared, ttl } = typeof module === 'undefined' ? BinanceMarket.cache : require('./market-cache');

  // Fixed public leaderboard sample, selected 2026-12-30. Only the addresses are frozen.
  const defaults = [
    '0xdf954bbe619273a56e0cfa90dad8382195dc7d72',
    '0xf517639a8872e756ac98d3c65507d2ebc25cc032',
    '0xecb63caa47c7c4e77f60f1ce858cf28dc2b82b00',
    '0xca4903c207a0df58bf37d4bc8bbc5210726f53c8',
    '0xfc27136e42af1732ddc9ce2605ea9bff1b959d9d',
    '0x7fdafde5cfb5465924316eced2d3715494c517d1',
    '0x64b766b07362405a9cc19c2226490f3015929da9',
    '0xfc667adba8d4837586078f4fdcdc29804337ca06',
    '0x469e9a7f624b04c24f0e64edf8d8a277e6bf58a5',
    '0x92cbb22a9b9fc01da9914c9b39ed904dd61b859c',
    '0x856c35038594767646266bc7fd68dc26480e910d',
    '0x1ad164cb0446d070a9caf23d1bed9b2cc3dae9b9',
    '0xcf5343ba750a6e30afbb1dadda08bc78f8c8ee11',
    '0xfe7ce058edc7cfcde9ef8262ba51f8d4796ab7ae',
    '0xaf0fdd39e5d92499b0ed9f68693da99c0ec1e92e',
    '0x31dea2516beee92135b96f464eeec3cf292a13f2',
    '0xb695651daa495f59dd2725c6fe98322d8b51a92d',
    '0xec85bc052ec5b6d6cb2b40f5caa45e39b61a77fe',
    '0x8af700ba841f30e0a3fcb0ee4c4a9d223e1efa05',
    '0xcac19662ec88d23fa1c81ac0e8570b0cf2ff26b3',
    '0xf5d81a135f756ca16544e53c20fc20643ec3ad53',
    '0x212dce60dcd9aba27b8f3ee21940129fe468f28c',
    '0x007d76eec0ba411ce873a8819df50dd443d967a0',
    '0x380b7a85ca1db98b6b11008db09454987ecd5b84'
  ];

  function symbol(input) {
    const name = input.trim().toUpperCase().replace(/[/\-]USDT$/, 'USDT');
    const pair = name.endsWith('USDT') ? name : name + 'USDT';
    if (!/^[\p{L}\p{N}]{1,28}USDT$/u.test(pair)) throw new Error('请输入币种或 USDT 合约代码。');
    return pair;
  }

  function addresses(input) {
    const list = [...new Set(input.toLowerCase().split(/[\s,，]+/).filter(Boolean))];
    if (!list.length || list.length > 32 || list.some(item => !/^0x[a-f0-9]{40}$/.test(item))) {
      throw new Error('请填写 1 至 32 个有效公开地址，每个地址为 0x 加 40 位十六进制字符。');
    }
    return list;
  }

  function number(input, min = -Infinity) {
    if ((typeof input !== 'number' && typeof input !== 'string') || !String(input).trim() ||
        !Number.isFinite(+input) || +input < min) throw new Error('数据格式异常');
    return +input;
  }
  const positive = value => number(value, Number.MIN_VALUE);
  const time = value => number(value, 1e12);

  function ratio(item) {
    const long = number(item.longAccount, 0), short = number(item.shortAccount, 0);
    if (Math.abs(long + short - 1) > 0.002) throw new Error('比例异常');
    return { long, short, time: time(item.timestamp) };
  }
  function series(items, pair, parse) {
    if (!Array.isArray(items) || !items.length || items.some(item => item.symbol && item.symbol !== pair)) {
      throw new Error('暂无该合约数据');
    }
    return items.map(parse).sort((a, b) => a.time - b.time);
  }
  function book(data) {
    function levels(rows, direction) {
      if (!Array.isArray(rows) || !rows.length) throw new Error('无挂单');
      let total = 0;
      return rows.map(([p, q]) => ({ price: positive(p), qty: positive(q) }))
        .sort((a, b) => (a.price - b.price) * direction)
        .map(level => ({ ...level, total: total += level.qty }));
    }
    const bids = levels(data.bids, -1), asks = levels(data.asks, 1);
    if (bids[0].price >= asks[0].price) throw new Error('盘口异常');
    return { bids, asks, time: time(data.T ?? data.E) };
  }
  function oiChange(history, hours) {
    if (!history?.length) return null;
    const end = history.at(-1);
    const start = history.find(item => item.time === end.time - hours * 3600000);
    return start?.qty ? (end.qty / start.qty - 1) * 100 : null;
  }
  function imbalance(flow) {
    const last = flow?.at(-1);
    return last && last.buy + last.sell > 0 ? last.buy / (last.buy + last.sell) : null;
  }
  function alerts(market) {
    const messages = [];
    const oi = oiChange(market.oi, 1);
    const share = imbalance(market.flow);
    if (Math.abs(oi) >= 2) messages.push('近 1 小时未平仓量变化 ' + oi.toFixed(2) + '%');
    if (share !== null && (share >= 0.7 || share <= 0.3)) {
      messages.push('最近 5 分钟主动' + (share >= 0.7 ? '买入' : '卖出') + '占比 ' +
        (Math.max(share, 1 - share) * 100).toFixed(1) + '%');
    }
    return messages;
  }

  async function request(url, options, signal) {
    const timeout = AbortSignal.timeout(9500);
    const response = await fetch(url, {
      ...options, cache: 'no-store', signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error', credentials: 'omit'
    });
    if (!response.ok) {
      const message = { 400: '合约无效或接口不支持', 429: '请求过频', 418: '请求过频', 451: '当前地区不可用' };
      const error = new Error(message[response.status] || 'HTTP ' + response.status);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  // Local console and QQ can share the same upstream requests. A standalone
  // site never contacts localhost, and a standalone QQ gateway still works.
  async function viaLocal(data, fallback, signal) {
    const origin = 'http://127.0.0.1:8768';
    if (typeof module === 'undefined' && location.origin !== origin) return fallback();
    const timeout = AbortSignal.timeout(22000);
    let response;
    try {
      response = await fetch(origin + '/api/market', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(data), redirect: 'error', credentials: 'omit',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
    } catch (error) {
      if (signal?.aborted || timeout.aborted) throw error;
      return fallback();
    }
    if (response.status === 404) return fallback();
    if (!response.ok) throw new Error('本机行情查询失败');
    return response.json();
  }

  async function binance(input, signal, { force = false } = {}) {
    const pair = symbol(input);
    const out = { pair, errors: {} };
    const stats = { period: '5m', limit: 289 };
    const history = parse => items => series(items, pair, parse);
    const ratios = history(ratio);
    const jobs = {
      price: ['premiumIndex', {}, item => ({
        mark: positive(item.markPrice), index: item.indexPrice == null || item.indexPrice === '' ? null : positive(item.indexPrice),
        funding: number(item.lastFundingRate), nextFunding: Number.isSafeInteger(item.nextFundingTime) ? item.nextFundingTime : null,
        time: time(item.time)
      })],
      ticker: ['ticker/24hr', {}, item => ({
        last: positive(item.lastPrice), change: number(item.priceChangePercent),
        volume: number(item.volume, 0), quote: number(item.quoteVolume, 0),
        high: positive(item.highPrice), low: positive(item.lowPrice), time: time(item.closeTime)
      })],
      interest: ['openInterest', {}, item => ({ qty: number(item.openInterest, 0), time: time(item.time) })],
      book: ['depth', { limit: 100 }, book],
      oi: ['openInterestHist', stats, history(item => ({
        qty: number(item.sumOpenInterest, 0), usd: number(item.sumOpenInterestValue, 0), time: time(item.timestamp)
      }))],
      global: ['globalLongShortAccountRatio', stats, ratios],
      accounts: ['topLongShortAccountRatio', stats, ratios],
      positions: ['topLongShortPositionRatio', stats, ratios],
      flow: ['takerlongshortRatio', stats, history(item => ({
        buy: number(item.buyVol, 0), sell: number(item.sellVol, 0), time: time(item.timestamp)
      }))]
    };
    await Promise.all(Object.entries(jobs).map(async ([key, [path, params, parse]]) => {
      const url = new URL((params.period ? '/futures/data/' : '/fapi/v1/') + path, 'https://fapi.binance.com');
      url.search = new URLSearchParams({ symbol: pair, ...params });
      try {
        out[key] = await shared.get(url.href, ttl.quote, async upstream => {
          const data = await request(url, {}, upstream);
          if (data.symbol && data.symbol !== pair) throw new Error('合约不符');
          return parse(data);
        }, { signal, force });
      } catch (error) {
        out.errors[key] = error.name === 'TimeoutError' ? '超时' : error instanceof TypeError ? '连接失败' : error.message;
      }
    }));
    signal?.throwIfAborted();
    return out;
  }

  function readWallet(wallet, state) {
    if (!Array.isArray(state.assetPositions)) throw new Error('仓位格式异常');
    const positions = [];
    for (const { position: p } of state.assetPositions) {
      const size = number(p.szi);
      if (!size) continue;
      if (!p.coin || typeof p.coin !== 'string') throw new Error('币种缺失');
      // A cross-margin account may have no calculable liquidation price.
      const liq = Number(p.liquidationPx);
      positions.push({
        wallet, coin: p.coin, size, entry: positive(p.entryPx), value: number(p.positionValue, 0),
        liquidation: Number.isFinite(liq) && liq > 0 ? liq : null,
        leverage: positive(p.leverage.value), pnl: number(p.unrealizedPnl)
      });
    }
    return { wallet, positions, time: time(state.time) };
  }

  async function sample(list = defaults, signal, { force = false } = {}) {
    const queue = addresses(list.join(' '));
    const key = 'hyperliquid:clearinghouseState:' + [...queue].sort().join(',');
    return shared.get(key, ttl.wallets, upstream => collect(queue, upstream), {
      signal, force, cacheable: result => result.wallets.length === result.total
    });
  }

  async function collect(queue, signal) {
    const total = queue.length, results = [];
    let limited = false;
    const deadline = AbortSignal.timeout(18000);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    async function worker() {
      while (queue.length && !limited && !stop.aborted) {
        const wallet = queue.shift();
        try {
          const data = await request('https://api.hyperliquid.xyz/info', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'clearinghouseState', user: wallet })
          }, stop);
          results.push(readWallet(wallet, data));
        } catch (error) {
          if (error.status === 429) limited = true;
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
    signal?.throwIfAborted();
    return {
      sampledAt: Date.now(), total, limited, wallets: results.map(r => r.wallet), positions: results.flatMap(r => r.positions),
      time: results.length ? Math.min(...results.map(r => r.time)) : null
    };
  }

  function select(snapshot, pair) {
    const base = symbol(pair).slice(0, -4);
    return snapshot.positions.filter(row => row.coin.toUpperCase() === base).sort((a, b) => b.value - a.value);
  }
  function changes(previous, latest, pair) {
    if (!previous || !latest || previous === latest) return [];
    const before = new Map(select(previous, pair).map(row => [row.wallet, row.size]));
    const after = new Map(select(latest, pair).map(row => [row.wallet, row.size]));
    return latest.wallets.filter(wallet => previous.wallets.includes(wallet)).map(wallet => {
      const from = before.get(wallet) || 0, to = after.get(wallet) || 0;
      const label = !from ? '新开' : !to ? '平仓' : from * to < 0 ? '反手' :
        Math.abs(from) < Math.abs(to) ? '加仓' : '减仓';
      return { wallet, from, to, label };
    }).filter(item => item.from !== item.to);
  }
  function priceStep(price, percent = 1) {
    const width = positive(price) * positive(percent) / 100;
    const unit = 10 ** Math.floor(Math.log10(width));
    return Number((Math.round(width / unit) * unit).toPrecision(10));
  }
  function buckets(positions, field, step) {
    positive(step);
    const bins = new Map();
    for (const item of positions) {
      if (item[field] == null) continue;
      const index = Math.floor(Number((positive(item[field]) / step).toPrecision(14)));
      if (!bins.has(index)) bins.set(index, {
        low: Number((index * step).toPrecision(14)), high: Number(((index + 1) * step).toPrecision(14)),
        long: 0, short: 0, longQty: 0, shortQty: 0, longs: 0, shorts: 0
      });
      const target = bins.get(index);
      const side = item.size > 0 ? 'long' : 'short';
      target[side] += item.value;
      target[side + 'Qty'] += Math.abs(item.size);
      target[side + 's']++;
    }
    return [...bins.values()].sort((a, b) => b.low - a.low);
  }

  return { defaults, addresses, symbol, viaLocal, binance, readWallet, sample, select, changes, priceStep, buckets, oiChange, imbalance, alerts };
})();

if (typeof module !== 'undefined') module.exports = MarketIntel;
