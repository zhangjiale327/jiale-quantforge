'use strict';

const BinanceMarket = (() => {
  // An older local server may still be serving the new HTML before it restarts.
  const cache = typeof module !== 'undefined' ? require('./market-cache') :
    typeof MarketCache !== 'undefined' ? MarketCache : {
      ttl: {}, shared: { get: (_key, _ttl, load, { signal }) => load(signal) }
    };
  const { shared, ttl } = cache;
  const spotEndpoint = 'https://data-api.binance.vision/api/v3/';
  const futuresEndpoint = 'https://fapi.binance.com/fapi/v1/';
  const hour = 3600000;
  const day = 24 * hour;
  const pageSize = 1000;
  const warmupDays = 500;
  const maxDays = 366 * 5;

  const dateString = timestamp => new Date(timestamp).toISOString().slice(0, 10);

  function lastClosedDay() {
    return dateString(Date.now() - day);
  }

  function timestamp(date) {
    const value = Date.parse(date);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(value) || dateString(value) !== date) {
      throw new Error('请填写有效的币安行情起止日期。');
    }
    return value;
  }

  async function get(endpoint, path, params, signal) {
    const url = new URL(path, endpoint);
    url.search = new URLSearchParams(params);
    let response;
    try {
      response = await fetch(url, { signal, cache: 'no-store', redirect: 'error' });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new Error('无法连接币安公开行情接口，请检查网络后重试。');
    }
    if (response.status === 418 || response.status === 429) {
      throw new Error('币安接口请求过于频繁，请稍后重试。');
    }
    if (response.status === 403 || response.status === 451) {
      throw new Error(`当前网络无法访问币安公开行情（HTTP ${response.status}）。`);
    }
    if (response.status === 400 && path === 'exchangeInfo') {
      throw new Error('找不到该币安交易对，请检查交易对代码。');
    }
    if (!response.ok) throw new Error(`币安行情请求失败（HTTP ${response.status}）。`);
    return response.json();
  }

  function exchangeInfo(url, load, signal, cache = shared) {
    return cache.get(url.href, ttl.catalog, async upstream => {
      const info = await load(upstream);
      if (!Array.isArray(info?.symbols) || !info.symbols.length ||
          info.symbols.some(item => typeof item?.symbol !== 'string' || !item.symbol || !(item.status || item.contractStatus))) {
        throw new Error('币安返回的市场目录格式有误。');
      }
      return info;
    }, { signal });
  }

  function catalog(endpoint, signal, params = {}) {
    const url = new URL('exchangeInfo', endpoint);
    url.search = new URLSearchParams(params);
    return exchangeInfo(url, upstream => get(endpoint, 'exchangeInfo', params, upstream), signal);
  }

  async function listMarkets(market, signal) {
    if (!['spot', 'perpetual'].includes(market)) throw new Error('请选择币安市场。');
    const perpetual = market === 'perpetual';
    const endpoint = perpetual ? futuresEndpoint : spotEndpoint;
    const info = await catalog(endpoint, signal);
    return info.symbols.filter(item => item.status === 'TRADING' && (perpetual
      ? item.contractType === 'PERPETUAL' && item.marginAsset === 'USDT' && item.quoteAsset === 'USDT'
      : item.isSpotTradingAllowed === true))
      .map(item => ({
        symbol: item.symbol, base: item.baseAsset, quote: item.quoteAsset,
        tickSize: item.filters?.find(filter => filter.filterType === 'PRICE_FILTER')?.tickSize
      }))
      .sort((a, b) => a.symbol.localeCompare(b.symbol));
  }

  async function dailyBars(request, path, symbol, from, until) {
    const engine = typeof module === 'undefined' ? QuantEngine : require('./engine.js');
    const csv = ['date,open,high,low,close'];
    for (let since = from; since < until; since += pageSize * day) {
      const next = Math.min(since + pageSize * day, until);
      const candles = await request(path, {
        symbol, interval: '1d', limit: pageSize, startTime: since, endTime: next - 1
      });
      if (!Array.isArray(candles)) throw new Error('币安返回的日线格式有误。');
      for (const candle of candles) {
        if (!Array.isArray(candle)) throw new Error('币安返回的日线格式有误。');
        const [openTime, open, high, low, close, , closeTime] = candle;
        if (!Number.isSafeInteger(openTime) || openTime % day !== 0 || openTime < since ||
            openTime >= next || closeTime !== openTime + day - 1) {
          throw new Error('币安返回的日线时间有误。');
        }
        csv.push([dateString(openTime), open, high, low, close].join(','));
      }
    }
    if (csv.length < 3) throw new Error('该区间的币安日线不足两条，请选择其他日期。');
    const bars = engine.parseCsv(csv.join('\n'));
    for (let i = 1; i < bars.length; i++) {
      if (Date.parse(bars[i].date) - Date.parse(bars[i - 1].date) !== day) {
        throw new Error(`币安日线在 ${bars[i - 1].date} 后有缺口，无法准确回测。`);
      }
    }
    return bars;
  }

  // 币安早期的资金费率记录缺少结算标记价，用同一整点的标记价小时线开盘价估算。
  async function fillFundingPrices(request, symbol, events) {
    const missing = events.filter(event => event.price === null);
    let i = 0;
    while (i < missing.length) {
      const startTime = Math.floor(missing[i].time / hour) * hour;
      const endTime = Math.min(startTime + pageSize * hour - 1, missing.at(-1).time);
      const candles = await request('markPriceKlines', {
        symbol, interval: '1h', startTime, endTime, limit: pageSize
      });
      if (!Array.isArray(candles)) throw new Error('币安的小时标记价格格式有误。');
      const prices = new Map(candles.map(candle => [candle[0], Number(candle[1])]));
      while (i < missing.length && missing[i].time <= endTime) {
        const event = missing[i++];
        const price = prices.get(Math.floor(event.time / hour) * hour);
        if (!Number.isFinite(price) || price <= 0 || event.time % hour >= 60000) {
          throw new Error(`${dateString(event.time)} 缺少可用于资金费结算的标记价格。`);
        }
        event.price = price;
        event.estimated = true;
      }
    }
    return missing.length;
  }

  async function fundingHistory(request, symbol, from, until, onboardDate) {
    const events = [];
    // 结算可按 1、4、8 小时等不同间隔发生。允许整点附近的毫秒延迟。
    const maxGap = 8 * hour + 60000;
    let cursor = from;
    let previous = Math.max(from, onboardDate || 0);
    while (cursor < until) {
      const page = await request('fundingRate', { symbol, startTime: cursor, endTime: until - 1, limit: pageSize });
      if (!Array.isArray(page)) throw new Error('币安返回的资金费率格式有误。');
      for (const item of page) {
        const time = item.fundingTime;
        const rate = Number(item.fundingRate);
        const price = item.markPrice == null || item.markPrice === '' ? null : Number(item.markPrice);
        if (item.symbol !== symbol || !Number.isSafeInteger(time) || time < cursor || time >= until ||
            item.fundingRate == null || String(item.fundingRate).trim() === '' || !Number.isFinite(rate) ||
            (price !== null && (!Number.isFinite(price) || price <= 0))) {
          throw new Error('币安返回的资金费率、时间或标记价格有误。');
        }
        if (time - previous > maxGap) throw new Error(`${dateString(previous)} 附近的资金费率历史有缺口。`);
        events.push({ time, rate, price });
        previous = time;
        cursor = time + 1;
      }
      if (page.length < pageSize) break;
    }
    if (!events.length || until - previous > maxGap) throw new Error('币安资金费率记录未覆盖回测区间。');
    const fundingPriceFallbacks = await fillFundingPrices(request, symbol, events);
    return { events, fundingPriceFallbacks };
  }

  function tradingRules(product, perpetual) {
    const filters = product.filters || [];
    const lot = filters.find(filter => filter.filterType === 'LOT_SIZE');
    const quantityStep = Number(lot?.stepSize);
    const minQty = Number(lot?.minQty);
    const notional = filters.find(filter => ['MIN_NOTIONAL', 'NOTIONAL'].includes(filter.filterType));
    const minNotional = Number(notional?.notional ?? notional?.minNotional ?? 0);
    if (!Number.isFinite(quantityStep) || quantityStep <= 0 ||
        (perpetual && (!Number.isFinite(minQty) || minQty <= 0 || !Number.isFinite(minNotional) || minNotional <= 0))) {
      throw new Error('币安未返回有效的下单数量或金额限制。');
    }
    return { lot: quantityStep, minQty, minNotional };
  }

  async function load({ symbol, start, end, signal, market = 'spot' }) {
    if (!['spot', 'perpetual'].includes(market)) throw new Error('请选择现货或 USDT 本位永续合约。');
    const perpetual = market === 'perpetual';
    const pair = symbol.trim().toUpperCase();
    if (!/^[\p{L}\p{N}]{2,32}$/u.test(pair)) throw new Error('请输入币安交易对代码，例如 BTCUSDT。');
    const startTime = timestamp(start);
    const endTime = timestamp(end);
    if (startTime >= endTime) throw new Error('回测区间至少需要两个日期。');
    if (end > lastClosedDay()) throw new Error('结束日期不能晚于 UTC 昨日。');
    if (endTime - startTime >= maxDays * day) throw new Error('一次最多获取约 5 年日线。');

    const endpoint = perpetual ? futuresEndpoint : spotEndpoint;
    const info = await catalog(endpoint, signal, perpetual ? {} : { symbol: pair });
    const product = info.symbols?.find(item => item.symbol === pair);
    if (perpetual) {
      if (product?.contractType !== 'PERPETUAL' || product.marginAsset !== 'USDT' || product.quoteAsset !== 'USDT') {
        throw new Error('找不到该币安 USDT 本位永续合约，请检查合约代码。');
      }
    } else if (!product?.isSpotTradingAllowed) {
      throw new Error('找不到该币安现货交易对。');
    }
    const { lot: quantityStep, minQty, minNotional } = tradingRules(product, perpetual);

    const key = ['binance', market, pair, '1d', start, end, product.onboardDate].join(':');
    const history = await shared.get(key, ttl.history, upstream => {
      const request = (path, params) => get(endpoint, path, params, upstream);
      return loadHistory(request, pair, start, end, startTime, endTime, perpetual, product.onboardDate);
    }, { signal });
    return {
      market, ...history, quantityStep, minQty, minNotional,
      symbol: pair, base: product.baseAsset, quote: product.quoteAsset
    };
  }

  async function loadHistory(request, pair, start, end, startTime, endTime, perpetual, onboardDate) {
    const until = endTime + day;
    const bars = await dailyBars(request, 'klines', pair, startTime - warmupDays * day, until);
    const first = bars.findIndex(bar => bar.date >= start);
    const last = bars[bars.length - 1].date;
    if (first < 0 || bars.length - first < 2) throw new Error('该区间的币安日线不足两条，请选择其他日期。');
    if (last !== end) throw new Error(`该交易对的日线只返回到 ${last}，请调整结束日期。`);

    let fundingPriceFallbacks = 0;
    if (perpetual) {
      const from = Date.parse(bars[first].date);
      const [marks, funding] = await Promise.all([
        dailyBars(request, 'markPriceKlines', pair, from, until),
        fundingHistory(request, pair, from, until, onboardDate)
      ]);
      if (marks.length !== bars.length - first) throw new Error('币安标记价格未覆盖回测区间。');
      fundingPriceFallbacks = funding.fundingPriceFallbacks;
      for (const [index, { open, high, low, close }] of marks.entries()) {
        const bar = bars[first + index];
        bar.mark = { open, high, low, close };
        bar.funding = [];
      }
      for (const event of funding.events) {
        const index = first + Math.floor((event.time - from) / day);
        bars[index].funding.push(event);
      }
    }
    return { bars, start: bars[first].date, warmup: first, fundingPriceFallbacks };
  }

  // Only contract metadata is shared with research. Every risk scan gets fresh
  // server time, candles, execution prices, mark prices and funding settlements.
  async function futuresFeed(signal) {
    const request = (path, params = {}) => get(futuresEndpoint, path, params, signal);
    const { serverTime: now } = await request('time');
    const futuresInfo = await catalog(futuresEndpoint, signal);
    if (!Number.isSafeInteger(now) || Math.abs(now - Date.now()) > 90000) {
      throw new Error('本机时间与币安时间偏差过大，请校对系统时间。');
    }
    const midnight = Math.floor(now / day) * day;
    const lastDay = dateString(midnight - day);
    async function snapshot(symbol, previous, { intraday = false } = {}) {
      const product = futuresInfo.symbols.find(item => item.symbol === symbol);
      if (!product || product.contractType !== 'PERPETUAL' || product.marginAsset !== 'USDT' ||
          product.quoteAsset !== 'USDT' || product.status !== 'TRADING') {
        throw new Error('当前没有可交易的 USDT 本位永续合约。');
      }
      const rules = tradingRules(product, true);
      const bars = intraday || previous?.signal.date === lastDay ? null :
        await dailyBars(request, 'klines', symbol, midnight - 1000 * day, midnight);
      let recent;
      if (intraday && !previous?.account.units) {
        const candles = await request('klines', { symbol, interval: '5m', limit: 25 });
        if (!Array.isArray(candles)) throw new Error('5 分钟行情格式有误。');
        recent = candles.filter(candle => candle[6] < now).map(candle => ({
          time: candle[0], open: Number(candle[1]), high: Number(candle[2]),
          low: Number(candle[3]), close: Number(candle[4]), volume: Number(candle[5])
        })).slice(-24);
        if (recent.length < 2 || recent.some((item, i) => !Number.isSafeInteger(item.time) ||
          ![item.open, item.high, item.low, item.close].every(price => Number.isFinite(price) && price > 0) ||
          !Number.isFinite(item.volume) || item.volume < 0 || (i && item.time - recent[i - 1].time !== 300000)) ||
          now - recent.at(-1).time > 660000) throw new Error('缺少连续的已收盘 5 分钟行情。');
      }
      if (bars && bars.at(-1).date !== lastDay) throw new Error('最近一根日线尚未完整返回。');
      const [ticker, premium] = await Promise.all([
        request('ticker/24hr', { symbol }), request('premiumIndex', { symbol })
      ]);
      const price = Number(ticker.lastPrice);
      const mark = Number(premium.markPrice);
      const changePct = Number(ticker.priceChangePercent);
      if (ticker.symbol !== symbol || premium.symbol !== symbol || !Number.isFinite(changePct) ||
          ![price, mark].every(value => Number.isFinite(value) && value > 0) ||
          ![ticker.closeTime, premium.time].every(time => Math.abs(now - time) < 120000)) {
        throw new Error('币安实时行情缺失或已过期。');
      }
      const funding = [];
      if (previous?.account.units && previous.nextFundingTime <= now) {
        const from = previous.nextFundingTime;
        const history = await fundingHistory(request, symbol, from, now + 1, product.onboardDate);
        funding.push(...history.events);
        if (funding[0].time > from + 60000) throw new Error('资金费记录缺失，等待币安更新。');
      }
      const nextFundingTime = premium.nextFundingTime;
      if (!Number.isSafeInteger(nextFundingTime) || nextFundingTime <= now) {
        throw new Error('币安正在更新资金费结算时间，请稍后重试。');
      }
      return { symbol, time: now, price, mark, changePct, nextFundingTime, funding, bars, recent, rules };
    }
    snapshot.list = () => futuresInfo.symbols.filter(item => item.status === 'TRADING' &&
      item.contractType === 'PERPETUAL' && item.marginAsset === 'USDT' && item.quoteAsset === 'USDT')
      .map(item => item.symbol);
    snapshot.board = async () => {
      const [tickers, premiums] = await Promise.all([request('ticker/24hr'), request('premiumIndex')]);
      if (!Array.isArray(tickers) || !Array.isArray(premiums)) throw new Error('币安全市场行情格式有误。');
      const marks = new Map(premiums.map(item => [item.symbol, item]));
      const rows = [];
      for (const ticker of tickers) {
        const product = futuresInfo.symbols.find(item => item.symbol === ticker.symbol);
        const premium = marks.get(ticker.symbol);
        if (!product || product.status !== 'TRADING' || product.contractType !== 'PERPETUAL' ||
            product.marginAsset !== 'USDT' || product.quoteAsset !== 'USDT' || !premium) continue;
        const price = Number(ticker.lastPrice);
        const mark = Number(premium.markPrice);
        const changePct = Number(ticker.priceChangePercent);
        const quoteVolume = Number(ticker.quoteVolume);
        const nextFundingTime = premium.nextFundingTime;
        if (![price, mark, quoteVolume].every(value => Number.isFinite(value) && value >= 0) ||
            !Number.isFinite(changePct) || price <= 0 || mark <= 0 ||
            !Number.isSafeInteger(nextFundingTime) || nextFundingTime <= now) continue;
        rows.push({
          symbol: ticker.symbol, price, mark, changePct, quoteVolume, nextFundingTime,
          rules: tradingRules(product, true)
        });
      }
      if (!rows.length) throw new Error('币安全市场行情缺失。');
      return rows;
    };
    return snapshot;
  }

  return { load, lastClosedDay, futuresFeed, listMarkets, exchangeInfo, cache };
})();

if (typeof module !== 'undefined') module.exports = BinanceMarket;
