'use strict';

const { oiChange } = require('../../market-data');

const minute = 60000;
const frames = [
  ['5m', 5 * minute, '5分钟'],
  ['15m', 15 * minute, '15分钟'],
  ['1h', 60 * minute, '1小时'],
  ['4h', 240 * minute, '4小时'],
  ['1d', 1440 * minute, '日线']
];
const priceText = value => String(Number(value.toPrecision(9)));
const percent = value => (value > 0 ? '+' : '') + value.toFixed(2) + '%';
const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;

function candles(rows, step, end) {
  if (!Array.isArray(rows) || rows.length < 21 || rows.at(-1)?.[0] !== end - step) return null;
  const bars = [];
  for (const [index, row] of rows.entries()) {
    const time = end - (rows.length - index) * step;
    if (!Array.isArray(row) || row[0] !== time || row[6] !== time + step - 1) return null;
    const fields = row.slice(1, 6);
    if (fields.length !== 5 || fields.some(value => !['number', 'string'].includes(typeof value) || !String(value).trim())) return null;
    const [open, high, low, close, volume] = fields.map(Number);
    if (![open, high, low, close].every(value => Number.isFinite(value) && value > 0) ||
        low > Math.min(open, close) || high < Math.max(open, close) ||
        !Number.isFinite(volume) || volume < 0) return null;
    const buy = row[9] == null || row[9] === '' ? NaN : Number(row[9]);
    bars.push({ open, high, low, close, volume, buy });
  }
  return bars;
}

function summarize(bars) {
  if (!bars) return null;
  const last = bars.at(-1);
  const average = mean(bars.slice(-20).map(bar => bar.close));
  return {
    last, average, trend: Math.sign(last.close - average),
    low: Math.min(...bars.slice(-12).map(bar => bar.low)),
    high: Math.max(...bars.slice(-12).map(bar => bar.high)),
    typicalVolume: mean(bars.slice(-21, -1).map(bar => bar.volume)),
    buyShare: last.volume > 0 && last.buy >= 0 && last.buy <= last.volume ? last.buy / last.volume : null
  };
}

function technicalLines(data, price) {
  const quick = data['5m'], hourly = data['1h'];
  const lines = [];
  if (!quick || !hourly) lines.push('方向 观望 · 缺少完整的 5 分钟或 1 小时收盘行情');
  else {
    const long = quick.trend > 0 && hourly.trend > 0 && price >= hourly.average && quick.buyShare > 0.5;
    const short = quick.trend < 0 && hourly.trend < 0 && price <= hourly.average &&
      quick.buyShare !== null && quick.buyShare < 0.5;
    lines.push(long ? '方向 偏多 · 5分钟与1小时趋势、主动买盘同向' :
      short ? '方向 偏空 · 5分钟与1小时趋势、主动卖盘同向' :
      '方向 观望 · 短线、小时趋势或成交方向尚未一致');
  }
  if (quick) {
    const support = priceText(quick.low), resistance = priceText(quick.high);
    lines.push(
      '多头防线 ' + support + '（支撑） · 收盘跌破则失守',
      '空头防线 ' + resistance + '（阻力） · 收盘站上则失守'
    );
    if (price > quick.high) lines.push('触发价已高于前阻力，等 5 分钟收盘确认');
    if (price < quick.low) lines.push('触发价已低于前支撑，等 5 分钟收盘确认');
    const flow = quick.buyShare === null ? '' : '主动买/卖 ' + (100 * quick.buyShare).toFixed(1) +
      '% / ' + (100 * (1 - quick.buyShare)).toFixed(1) + '%';
    const volume = quick.typicalVolume > 0 ? '成交量为前20根均量的 ' +
      (quick.last.volume / quick.typicalVolume).toFixed(2) + ' 倍' : '';
    if (flow || volume) lines.push('最近已收盘5分钟 · ' + [flow, volume].filter(Boolean).join(' · '));
  } else lines.push('多空防线 暂无可用价位');
  const trends = frames.map(([key, , label]) => {
    const frame = data[key];
    return label + ' ' + (frame ? ({ '-1': '偏空', 0: '走平', 1: '偏多' })[frame.trend] : '缺失');
  });
  lines.push('K线收盘对比 MA20 · ' + trends.join(' / '));
  if (hourly) lines.push('1小时 MA20 ' + priceText(hourly.average) + ' · 近12根区间 ' +
    priceText(hourly.low) + '–' + priceText(hourly.high));
  return lines;
}

async function analyzeAlert(alert, { request = fetch, signal = AbortSignal.timeout(6000), now = Date.now } = {}) {
  const coin = alert.market === '币本位';
  const origin = coin ? 'https://dapi.binance.com' : 'https://fapi.binance.com';
  const prefix = coin ? '/dapi/v1/' : '/fapi/v1/';
  const symbol = alert.symbol;
  const time = alert.time;
  const missing = [];
  async function read(label, path, params, parse) {
    try {
      const url = new URL(path, origin);
      url.search = new URLSearchParams(params);
      const response = await request(url.href, { signal, redirect: 'error' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = parse(await response.json());
      if (data == null) throw new Error('数据缺失');
      return data;
    } catch {
      missing.push(label);
      return null;
    }
  }

  const candleJobs = frames.map(async ([key, step, label]) => {
    const end = Math.floor(time / step) * step;
    const bars = await read(label + 'K线', prefix + 'klines',
      { symbol, interval: key, limit: 30, endTime: end - 1 }, rows => candles(rows, step, end));
    return [key, summarize(bars)];
  });
  const fresh = (timestamp, maxAge) => Number.isFinite(timestamp) &&
    timestamp >= time - maxAge && timestamp <= now() + minute;
  const sameSymbol = item => item?.symbol === symbol;
  const pair = alert.product?.pair;
  const contractType = alert.product?.contractType;
  const stats = coin ? { pair, period: '5m' } : { symbol, period: '5m' };
  const statsAvailable = !coin || Boolean(pair && contractType);
  const matchesStats = item => coin ? item?.pair === pair : sameSymbol(item);
  const [entries, mark, ticker, depth, interest, history, global, accounts, top] = await Promise.all([
    Promise.all(candleJobs),
    read('标记价/资金费率', prefix + 'premiumIndex', { symbol }, raw => {
      const item = Array.isArray(raw) ? raw.find(sameSymbol) : raw;
      return sameSymbol(item) && fresh(item.time, 90 * 1000) && Number(item.markPrice) > 0 ? item : null;
    }),
    read('24小时行情', prefix + 'ticker/24hr', { symbol }, raw => {
      const item = Array.isArray(raw) ? raw.find(sameSymbol) : raw;
      return sameSymbol(item) && fresh(item.closeTime, 2 * minute) && Number.isFinite(Number(item.priceChangePercent)) &&
        Number(item.lowPrice) > 0 && Number(item.highPrice) >= Number(item.lowPrice) ? item : null;
    }),
    read('盘口', prefix + 'depth', { symbol, limit: 20 }, item => {
      if (!fresh(item.T ?? item.E, 90 * 1000) || !item.bids?.length || !item.asks?.length) return null;
      const bids = item.bids.map(level => level.map(Number)), asks = item.asks.map(level => level.map(Number));
      if (![...bids, ...asks].every(level => level.length === 2 && level.every(value => Number.isFinite(value) && value > 0)) ||
          bids[0][0] >= asks[0][0]) return null;
      const bidUnits = bids.reduce((sum, [, quantity]) => sum + quantity, 0);
      const askUnits = asks.reduce((sum, [, quantity]) => sum + quantity, 0);
      return { bid: bids[0][0], ask: asks[0][0], share: bidUnits / (bidUnits + askUnits) };
    }),
    read('未平仓量', prefix + 'openInterest', { symbol }, item =>
      sameSymbol(item) && fresh(item.time, 2 * minute) && Number(item.openInterest) > 0 ? Number(item.openInterest) : null),
    !statsAvailable ? null : read('持仓量变化', '/futures/data/openInterestHist',
      { ...stats, ...(coin ? { contractType } : {}), limit: 13 }, rows => {
      if (!Array.isArray(rows) || rows.length < 13 || !rows.every(item => matchesStats(item) &&
          (!coin || item.contractType === contractType) && Number(item.sumOpenInterest) > 0)) return null;
      const points = rows.map(item => ({ time: item.timestamp, qty: Number(item.sumOpenInterest) })).sort((a, b) => a.time - b.time);
      return fresh(points.at(-1).time, 15 * minute) ? oiChange(points, 1) : null;
    }),
    ...[['全体账户', 'globalLongShortAccountRatio'], ['大户账户', 'topLongShortAccountRatio'],
      ['大户持仓', 'topLongShortPositionRatio']].map(([label, endpoint]) =>
      !statsAvailable ? null : read(label + '多空比', '/futures/data/' + endpoint, { ...stats, limit: 1 }, rows => {
        const item = rows?.[0];
        const ratio = Number(item?.longShortRatio);
        return matchesStats(item) && fresh(item.timestamp, 15 * minute) && ratio >= 0 && Number.isFinite(ratio) ? ratio : null;
      }))
  ]);
  const lines = technicalLines(Object.fromEntries(entries), alert.price);
  if (ticker) {
    const turnover = Number(coin ? ticker.volume : ticker.quoteVolume);
    lines.push('24小时 ' + percent(Number(ticker.priceChangePercent)) + ' · 区间 ' +
      priceText(Number(ticker.lowPrice)) + '–' + priceText(Number(ticker.highPrice)) +
      (turnover > 0 && Number.isFinite(turnover) ? ' · ' + (coin ? '成交量 ' : '成交额 ') + priceText(turnover) +
        (coin ? ' 张' : ' 报价币单位') : ''));
  }
  if (mark) {
    const rate = mark.lastFundingRate === undefined || mark.lastFundingRate === '' ? NaN : Number(mark.lastFundingRate);
    const index = Number(mark.indexPrice);
    lines.push('标记价 ' + priceText(Number(mark.markPrice)) + (index > 0 ? ' · 指数价 ' + priceText(index) : '') +
      (Number.isFinite(rate) ? ' · 资金费率 ' + (rate * 100).toFixed(4) + '%' : ''));
  }
  if (depth) lines.push('买一/卖一 ' + priceText(depth.bid) + ' / ' + priceText(depth.ask) +
    ' · 前20档买量占 ' + (depth.share * 100).toFixed(1) + '%');
  if (interest !== null || history !== null) lines.push('未平仓量 ' + (interest === null ? '暂无' :
    priceText(interest) + (coin ? ' 张' : ' 基础币单位')) + (history === null ? '' : ' · 1小时 ' + percent(history)));
  const ratios = [['全体账户', global], ['大户账户', accounts], ['大户持仓', top]]
    .filter(([, ratio]) => ratio !== null).map(([label, ratio]) => label + ' ' + ratio.toFixed(2));
  if (ratios.length) lines.push((coin ? pair + '（币本位交易对汇总）' : '') + '多/空比 · ' + ratios.join(' · '));
  if (!statsAvailable) missing.push('多空比', '持仓量变化');
  if (missing.length) lines.push('暂无数据 · ' + missing.join('、'));
  return lines.join('\n');
}

module.exports = { analyzeAlert };
