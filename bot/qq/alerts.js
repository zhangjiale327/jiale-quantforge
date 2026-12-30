'use strict';

const markets = [
  { id: 'usd', label: 'U本位', catalog: 'https://fapi.binance.com/fapi/v1/exchangeInfo',
    prices: 'https://fapi.binance.com/fapi/v2/ticker/price' },
  { id: 'coin', label: '币本位', catalog: 'https://dapi.binance.com/dapi/v1/exchangeInfo',
    prices: 'https://dapi.binance.com/dapi/v1/ticker/price' }
];
const interval = 10000;
const windowMs = 5 * 60000;
const maxGap = 25000;
const catalogAge = 5 * 60000;
const defaultThreshold = 3;

function validateThreshold(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0.01 || value > 1000) {
    throw new Error('涨幅阈值须为 0.01% 至 1000%。');
  }
  return value;
}

function createDetector(initialThreshold = defaultThreshold) {
  let threshold = validateThreshold(initialThreshold);
  const history = new Map();
  function update(market, symbols, prices, time) {
    const alerts = [];
    let ready = 0;
    const valid = new Set();
    for (const row of prices) {
      const price = Number(row.price);
      if (!symbols.has(row.symbol) || !Number.isFinite(price) || price <= 0 || valid.has(row.symbol)) continue;
      valid.add(row.symbol);
      const key = market.id + ':' + row.symbol;
      let state = history.get(key);
      if (!state) {
        state = { samples: [], above: false };
        history.set(key, state);
      }
      const samples = state.samples;
      if (samples.length && time <= samples.at(-1).time) continue;
      if (samples.length && time - samples.at(-1).time > maxGap) {
        samples.length = 0;
        state.above = false;
      }
      const target = time - windowMs;
      while (samples.length > 1 && samples[1].time <= target) samples.shift();
      const baseline = samples[0];
      samples.push({ time, price });
      if (!baseline || baseline.time > target || target - baseline.time > maxGap) continue;
      ready++;
      const change = (price / baseline.price - 1) * 100;
      const above = change >= threshold - 1e-10;
      if (above && !state.above) {
        alerts.push({ market: market.label, symbol: row.symbol, time, price, previousPrice: baseline.price,
          previousTime: baseline.time, change, threshold });
      }
      state.above = above;
    }
    for (const key of history.keys()) {
      if (key.startsWith(market.id + ':') && !symbols.has(key.slice(market.id.length + 1))) history.delete(key);
    }
    return { alerts, count: valid.size, ready };
  }
  return { update, setThreshold(value) { threshold = validateThreshold(value); } };
}

function formatAlerts(alerts) {
  const time = new Date(alerts[0].time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  return ['🚨 币安全市场合约涨幅预警', `滚动5分钟涨幅达到${alerts[0].threshold}%`, time + '（北京时间）', '',
    ...alerts.map(alert => `${alert.symbol} · ${alert.market} · +${alert.change.toFixed(2)}%\n${alert.previousPrice} → ${alert.price}`)]
    .join('\n');
}

function createMarketMonitor({ notify, request = fetch, now = Date.now, autoStart = true,
  threshold: initialThreshold = defaultThreshold } = {}) {
  let threshold = validateThreshold(initialThreshold);
  const detector = createDetector(threshold);
  function setThreshold(value) {
    threshold = validateThreshold(value);
    detector.setThreshold(threshold);
  }
  const catalog = new Map();
  const coverage = new Map();
  const failures = new Map();
  let stopped = false;
  let busy = false;
  let timer;
  let lastScan = null;
  let lastAlert = null;
  let delivery = '';
  let notification = Promise.resolve();

  async function get(url) {
    const response = await request(url, { signal: AbortSignal.timeout(8000), redirect: 'error' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response.json();
  }

  async function collect(market) {
    let info = catalog.get(market.id);
    if (!info || now() - info.time >= catalogAge) {
      const data = await get(market.catalog);
      if (!Array.isArray(data.symbols)) throw new Error('合约目录格式异常');
      const symbols = new Set(data.symbols.filter(item => (item.status ?? item.contractStatus) === 'TRADING')
        .map(item => item.symbol));
      if (!symbols.size) throw new Error('合约目录为空');
      info = { symbols, time: now() };
      catalog.set(market.id, info);
    }
    const prices = await get(market.prices);
    if (!Array.isArray(prices)) throw new Error('合约行情格式异常');
    const time = now();
    return { symbols: info.symbols, prices, time };
  }

  async function tick() {
    if (busy || stopped) return;
    busy = true;
    try {
      const results = await Promise.allSettled(markets.map(collect));
      if (stopped) return;
      const alerts = [];
      for (const [index, result] of results.entries()) {
        const market = markets[index];
        if (result.status === 'fulfilled') {
          const { symbols, prices, time } = result.value;
          const data = detector.update(market, symbols, prices, time);
          coverage.set(market.id, { label: market.label, total: symbols.size, count: data.count, ready: data.ready, time });
          failures.delete(market.id);
          alerts.push(...data.alerts);
          lastScan = Math.max(lastScan || 0, time);
        } else {
          failures.set(market.id, market.label + '行情获取失败');
        }
      }
      if (alerts.length) {
        alerts.sort((a, b) => b.change - a.change);
        lastAlert = alerts[0];
        delivery = '等待发送';
        notification = notification.then(async () => {
          if (stopped) return;
          try {
            for (let offset = 0; offset < alerts.length; offset += 10) {
              await notify(formatAlerts(alerts.slice(offset, offset + 10)));
            }
            delivery = '已发送到绑定群';
          } catch (error) {
            delivery = '告警发送失败' + (error.code ? '（' + error.code + '）' : '（QQ 群未连接或未绑定）');
          }
        });
      }
    } finally {
      busy = false;
    }
  }

  function snapshot() {
    return {
      intervalSeconds: interval / 1000, windowMinutes: windowMs / 60000, threshold,
      coverage: [...coverage.values()], lastScan, lastAlert, delivery, errors: [...failures.values()]
    };
  }

  if (autoStart) {
    tick();
    timer = setInterval(tick, interval);
  }
  return { tick, snapshot, setThreshold, flush: () => notification, stop() { stopped = true; clearInterval(timer); } };
}

module.exports = { createDetector, createMarketMonitor, formatAlerts, markets, defaultThreshold, validateThreshold };
