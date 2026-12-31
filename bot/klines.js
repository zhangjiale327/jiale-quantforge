'use strict';

const { shared, ttl } = require('../market-cache');
const stamp = time => new Date(time).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', hour12: false, month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit'
});
const frames = [
  { key: 'm5', interval: '5m', step: 300000, limit: 24, show: 12, label: '5分钟' },
  { key: 'h1', interval: '1h', step: 3600000, limit: 60, show: 12, label: '1小时' },
  { key: 'd1', interval: '1d', step: 86400000, limit: 14, show: 10, label: '日线' }
];

function parseClosed(rows, step, until, limit) {
  if (!Array.isArray(rows) || rows.length < 2) return null;
  const bars = [];
  for (const row of rows) {
    if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) || row[6] !== row[0] + step - 1) return null;
    if (row[0] + step > until) continue;
    const [open, high, low, close, volume] = row.slice(1, 6).map(Number);
    if (![open, high, low, close].every(n => Number.isFinite(n) && n > 0) ||
        !Number.isFinite(volume) || volume < 0 || high < Math.max(open, close) || low > Math.min(open, close)) {
      return null;
    }
    if (bars.length && row[0] - bars.at(-1).time !== step) return null;
    bars.push({
      time: row[0], open: String(row[1]), high: String(row[2]), low: String(row[3]),
      close: String(row[4]), volume: String(row[5]), closeN: close, openN: open, highN: high, lowN: low, volumeN: volume
    });
  }
  const recent = bars.slice(-limit);
  return recent.length >= 2 && recent.at(-1).time === until - step ? recent : null;
}

async function fetchClosed(pair, interval, step, limit, now) {
  const until = Math.floor(now / step) * step;
  const url = new URL('https://fapi.binance.com/fapi/v1/klines');
  url.search = new URLSearchParams({ symbol: pair, interval, limit, endTime: until - 1 });
  return shared.get(url.href, ttl.history, async signal => {
    const response = await fetch(url, { signal, redirect: 'error', cache: 'no-store' });
    if (!response.ok) throw new Error('无' + interval + '行情');
    return parseClosed(await response.json(), step, until, limit);
  }, { signal: AbortSignal.timeout(9500), cacheable: bars => bars?.length === limit });
}

async function loadFrames(pair, now, hourlyRows) {
  const untilHour = Math.floor(now / 3600000) * 3600000;
  const hourly = parseClosed(hourlyRows, 3600000, untilHour, 60);
  const [m5, d1] = await Promise.all([
    fetchClosed(pair, '5m', 300000, 24, now).catch(() => null),
    fetchClosed(pair, '1d', 86400000, 14, now).catch(() => null)
  ]);
  return { m5, h1: hourly, d1 };
}

function summarize(frame, bars) {
  const recent = bars.slice(-frame.show);
  const high = Math.max(...recent.map(bar => bar.highN));
  const low = Math.min(...recent.map(bar => bar.lowN));
  const change = (recent.at(-1).closeN / recent[0].openN - 1) * 100;
  const volume = recent.reduce((sum, bar) => sum + bar.volumeN, 0).toLocaleString('en-US', { maximumSignificantDigits: 6 });
  const lines = [
    frame.label + ' 近' + recent.length + '根已收盘 · 收 ' + recent.at(-1).close +
      ' · 区间 ' + low + '–' + high + ' · 涨跌 ' + change.toFixed(2) + '% · 量 ' + volume
  ];
  for (const bar of recent) {
    lines.push(stamp(bar.time) + ' 开 ' + bar.open + ' 高 ' + bar.high +
      ' 低 ' + bar.low + ' 收 ' + bar.close + ' 量 ' + bar.volume);
  }
  return lines;
}

function klineText(inputs) {
  const source = inputs?.frames || {};
  const lines = [];
  for (const frame of frames) {
    const bars = source[frame.key] || (frame.key === 'h1' ? parseClosed(inputs?.rows, frame.step,
      (inputs?.rows?.at(-1)?.[0] || 0) + frame.step, frame.limit) : null);
    if (bars?.length) lines.push(...summarize(frame, bars));
    else if (frame.key !== 'h1' || inputs?.rows) lines.push(frame.label + ' K 线暂不可用');
  }
  return lines.join('\n');
}

module.exports = { frames, parseClosed, fetchClosed, loadFrames, klineText };
