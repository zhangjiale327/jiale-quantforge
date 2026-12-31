'use strict';

const { shared, ttl } = require('../market-cache');
const { listMarkets } = require('../binance');
const { imbalance } = require('../market-data');
const { loadFrames } = require('./klines');

const hour = 3600000;
const minute = 60000;
const stamp = time => new Date(time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const positive = n => Number.isFinite(n) && n > 0;

async function loadInputs(pair, now) {
  const until = Math.floor(now / hour) * hour;
  const url = new URL('https://fapi.binance.com/fapi/v1/klines');
  url.search = new URLSearchParams({ symbol: pair, interval: '1h', limit: 60, endTime: until - 1 });
  const signal = AbortSignal.timeout(9500);
  const [markets, rows] = await Promise.all([
    listMarkets('perpetual', signal),
    shared.get(url.href, ttl.history, async upstream => {
      const response = await fetch(url, { signal: upstream, redirect: 'error', cache: 'no-store' });
      if (!response.ok) throw new Error('无小时行情');
      return response.json();
    }, { signal, cacheable: data => hourlyStats(data, until) !== null })
  ]);
  return {
    tickSize: markets.find(item => item.symbol === pair)?.tickSize,
    rows,
    frames: await loadFrames(pair, now, rows)
  };
}

function hourlyStats(rows, until) {
  if (!Array.isArray(rows) || rows.length !== 60) return null;
  const closes = [];
  let range = 0;
  for (const [index, row] of rows.entries()) {
    const start = until - (60 - index) * hour;
    if (!Array.isArray(row) || row[0] !== start || row[6] !== start + hour - 1) return null;
    const fields = row.slice(1, 6);
    if (fields.some(value => !['number', 'string'].includes(typeof value))) return null;
    const [open, high, low, close, volume] = fields.map(Number);
    if (![open, high, low, close, volume].every(positive) ||
        high < Math.max(open, close) || low > Math.min(open, close)) return null;
    if (index >= 46) {
      const previous = closes.at(-1);
      range += Math.max(high, previous) - Math.min(low, previous);
    }
    closes.push(close);
  }
  const mean = n => closes.slice(-n).reduce((a, b) => a + b, 0) / n;
  return { fast: mean(20), slow: mean(60), atr: range / 14, close: closes.at(-1) };
}

function wait(pair, reason) {
  return { pair, side: 'wait', title: pair + ' · 观望', detail: reason + '\n暂无有效入场区间，等待下一次确认。' };
}

function calculateEntry(data, inputs, now) {
  const { price, pair, flow } = data;
  const until = Math.floor(now / hour) * hour;
  const recent = (time, age) => Number.isSafeInteger(time) && time <= now + 5000 && now - time <= age;
  if (!positive(price?.mark) || !recent(price.time, 90000)) return wait(pair, '币安标记价缺失或超过 90 秒。');
  const stats = hourlyStats(inputs?.rows, until);
  if (!stats) return wait(pair, '需要最近 60 根连续、已收盘的 1 小时 K 线。');
  const tick = Number(inputs.tickSize);
  if (!positive(tick) || !/^\d+(?:\.\d{1,12})?$/.test(String(inputs.tickSize))) {
    return wait(pair, '无法确认合约交易状态或最小价格变动单位。');
  }
  const { fast, slow, atr, close } = stats;
  const precision = String(inputs.tickSize).replace(/0+$/, '').split('.')[1]?.length || 0;
  const fmt = n => n.toFixed(precision);
  const basis = '1 小时收盘 ' + fmt(close) + ' · 均线 20 / 60 为 ' + fmt(fast) + ' / ' + fmt(slow) + ' · ATR(14) ' + fmt(atr);
  // A close outside both averages defines a bias, even before a crossover.
  // If the averages disagree, require extra separation and stronger order flow.
  const upperMA = Math.max(fast, slow), lowerMA = Math.min(fast, slow);
  const sign = close > upperMA ? 1 : close < lowerMA ? -1 : 0;
  const long = sign > 0;
  const anchor = long ? upperMA : lowerMA;
  const aligned = (fast - slow) * sign >= 0.25 * atr;
  if (!positive(atr) || !sign || (!aligned && Math.abs(close - anchor) < 0.25 * atr)) {
    return wait(pair, basis + '。趋势不明确，等待收盘价脱离均线区间。');
  }
  const buyShare = imbalance(flow);
  if (!recent(flow?.at(-1)?.time, 15 * minute) || !Number.isFinite(buyShare) || buyShare < 0 || buyShare > 1) {
    return wait(pair, basis + '。5 分钟主动成交数据缺失或过期。');
  }
  const share = long ? buyShare : 1 - buyShare;
  const action = long ? '主动买入' : '主动卖出';
  const evidence = basis + '，5 分钟' + action + '占 ' + (share * 100).toFixed(1) + '%';
  if (share <= 0.35) return wait(pair, evidence + '。主动成交明显逆势。');

  // Work in whole ticks. The target uses the least favorable entry in the zone.
  const center = Math.round(anchor / tick);
  const half = Math.floor(0.2 * atr / tick);
  const lower = center - half, upper = center + half;
  const stop = center - sign * Math.ceil(atr / tick);
  const worst = long ? upper : lower;
  const target = worst + 2 * (worst - stop);
  if (half < 1 || ![lower, upper, stop, target].every(n => Number.isSafeInteger(n) && n > 0)) {
    return wait(pair, '波动幅度或价格精度不适合计算入场区间。');
  }
  const level = ticks => fmt(ticks * tick);
  if (long ? price.mark < +level(lower) : price.mark > +level(upper)) {
    return wait(pair, evidence + '。标记价已穿过均线附近的入场区间，等待新的小时线确认。');
  }
  const inZone = price.mark >= +level(lower) && price.mark <= +level(upper);
  const threshold = aligned ? 50 : 55;
  const confirmed = share > threshold / 100;
  const state = !inZone ? (long ? '等待回踩' : '等待反弹') :
    confirmed ? '快照满足条件，需复核' : '等待主动成交确认';
  const expiresAt = Math.min(until + hour, price.time + 15 * minute, flow.at(-1).time + 15 * minute);
  if (expiresAt <= now) return wait(pair, '行情快照已过期。');
  // Keep display precision and trigger flags identical across the web and QQ clients.
  const levels = { low: level(lower), high: level(upper), center: level(center), stop: level(stop), target: level(target) };
  return {
    reference: {
      levels, state, aligned, inZone, confirmed, action, threshold, share: (share * 100).toFixed(1),
      mark: price.mark, time: price.time, close: fmt(close), fast: fmt(fast), slow: fmt(slow), atr: fmt(atr)
    },
    pair, side: long ? 'long' : 'short', expiresAt,
    title: pair + ' · ' + (long ? '做多' : '做空') + '参考 · ' + (aligned ? '' : '反转待确认 · ') + state,
    detail: [
      '参考入场 ' + levels.low + '–' + levels.high + ' USDT · 中心价 ' + levels.center,
      '触发条件 · 标记价进入区间且 5 分钟' + action + '占比超过 ' + threshold + '%',
      '失效价 ' + levels.stop + ' · 参考目标 ' + levels.target + ' USDT（毛盈亏比至少 2:1）',
      evidence,
      '北京时间 ' + stamp(price.time) + ' 标记价 ' + price.mark + ' · ' + stamp(expiresAt) + ' 到期',
      '仅供模拟研究，未扣费用和滑点，未下单。'
    ].join('\n')
  };
}

function currentEntry(setup, now) {
  return setup.expiresAt && now >= setup.expiresAt ? wait(setup.pair, '行情快照已过期，请重新查询。') : setup;
}

const entryText = setup => setup.title + '\n' + setup.detail;
module.exports = { loadInputs, calculateEntry, currentEntry, entryText };
