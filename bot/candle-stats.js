'use strict';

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

module.exports = { candles, summarize };
