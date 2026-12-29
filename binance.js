'use strict';

const BinanceMarket = (() => {
  const endpoint = 'https://data-api.binance.vision/api/v3/';
  const day = 86400000;
  const maxCandlesPerRequest = 1000;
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

  async function get(path, params, signal) {
    let response;
    try {
      response = await fetch(endpoint + path + '?' + new URLSearchParams(params), { signal });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new Error('无法连接币安公开行情接口。请检查网络，或用 CSV 导入行情。');
    }
    if (response.status === 418 || response.status === 429) {
      throw new Error('币安接口请求过于频繁，请稍后重试。');
    }
    if (response.status === 403 || response.status === 451) {
      throw new Error(`当前网络无法访问币安公开行情（HTTP ${response.status}）。可用 CSV 导入行情。`);
    }
    if (response.status === 400 && path === 'exchangeInfo') {
      throw new Error('找不到该币安交易对，请检查交易对代码。');
    }
    if (!response.ok) throw new Error(`币安行情请求失败（HTTP ${response.status}）。`);
    return response.json();
  }

  async function load({ symbol, start, end, signal }) {
    const pair = symbol.trim().toUpperCase();
    if (!/^[A-Z0-9]{2,32}$/.test(pair)) throw new Error('请输入币安交易对代码，例如 BTCUSDT。');
    const startTime = timestamp(start);
    const endTime = timestamp(end);
    if (startTime >= endTime) throw new Error('回测区间至少需要两个日期。');
    if (end > lastClosedDay()) throw new Error('结束日期不能晚于 UTC 昨日。');
    if (endTime - startTime >= maxDays * day) throw new Error('一次最多获取约 5 年日线。');

    const markets = await get('exchangeInfo', { symbol: pair }, signal);
    const market = markets?.symbols?.find(item => item.symbol === pair && item.isSpotTradingAllowed);
    if (!market) throw new Error('找不到该币安现货交易对。');
    const quantityStep = Number(market.filters?.find(filter => filter.filterType === 'LOT_SIZE')?.stepSize);
    if (!Number.isFinite(quantityStep) || quantityStep <= 0) throw new Error('币安未返回有效的现货数量步长。');

    const csv = ['date,open,high,low,close'];
    const until = endTime + day;
    for (let since = startTime - warmupDays * day; since < until; since += maxCandlesPerRequest * day) {
      const next = Math.min(since + maxCandlesPerRequest * day, until);
      const candles = await get('klines', {
        symbol: pair,
        interval: '1d',
        limit: maxCandlesPerRequest,
        startTime: since,
        endTime: next - 1
      }, signal);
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
    const bars = QuantEngine.parseCsv(csv.join('\n'));
    const first = bars.findIndex(bar => bar.date >= start);
    const last = bars[bars.length - 1].date;
    if (first < 0 || bars.length - first < 2) throw new Error('该区间的币安日线不足两条，请选择其他日期。');
    for (let i = 1; i < bars.length; i++) {
      if (Date.parse(bars[i].date) - Date.parse(bars[i - 1].date) !== day) {
        throw new Error(`币安日线在 ${bars[i - 1].date} 后有缺口，无法准确回测。`);
      }
    }
    if (last !== end) throw new Error(`该交易对的日线只返回到 ${last}，请调整结束日期。`);

    return {
      bars, start: bars[first].date, warmup: first, quantityStep,
      symbol: pair, base: market.baseAsset, quote: market.quoteAsset
    };
  }

  return { load, lastClosedDay };
})();
