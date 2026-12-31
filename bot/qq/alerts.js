'use strict';

const { analyzeAlert } = require('./alert-analysis');
const { exchangeInfo } = require('../../binance');
const { create, shared } = require('../../market-cache');

const markets = [
  { id: 'usd', label: 'U本位', catalog: 'https://fapi.binance.com/fapi/v1/exchangeInfo',
    prices: 'https://fapi.binance.com/fapi/v2/ticker/price' },
  { id: 'coin', label: '币本位', catalog: 'https://dapi.binance.com/dapi/v1/exchangeInfo',
    prices: 'https://dapi.binance.com/dapi/v1/ticker/price' }
];
const interval = 10000;
const windowMs = 5 * 60000;
const maxGap = 25000;
const defaultThreshold = 3;
const maxMessageLength = 1600;
const analysisMaxAge = 90 * 1000;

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
          previousTime: baseline.time, change, threshold, product: symbols.get?.(row.symbol) });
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
  return ['🚨 币安全市场合约涨幅预警',
    `📈 滚动5分钟涨幅达到${alerts[0].threshold}%`,
    '⏱ ' + time + '（北京时间）',
    ...alerts.map(alert => [
      `🪙 ${alert.symbol} · ${alert.market} · +${alert.change.toFixed(2)}%`,
      `💵 ${alert.previousPrice} → ${alert.price}`,
      alert.analysis && alert.analysis.split('\n').map(line => {
        if (line.startsWith('方向 ')) return '🧭 ' + line;
        if (line.startsWith('多头防线')) return '🟢 ' + line;
        if (line.startsWith('空头防线')) return '🔴 ' + line;
        if (line.startsWith('触发价')) return '⚠️ ' + line;
        if (line.startsWith('最近已收盘') || line.startsWith('K线') || line.startsWith('1小时')) return '🕯 ' + line;
        if (line.startsWith('24小时')) return '📈 ' + line;
        if (line.startsWith('标记价')) return '💸 ' + line;
        if (line.startsWith('买一/卖一')) return '📚 ' + line;
        if (line.startsWith('未平仓量')) return '📌 ' + line;
        if (line.includes('多/空比')) return '⚖️ ' + line;
        if (line.startsWith('暂无数据') || line.startsWith('多空防线')) return '⚠️ ' + line;
        return '▫️ ' + line;
      }).join('\n')
    ].filter(Boolean).join('\n'))].join('\n\n');
}

function createMarketMonitor({ notify, analyze = analyzeAlert, request = fetch, now = Date.now, autoStart = true,
  threshold: initialThreshold = defaultThreshold } = {}) {
  let threshold = validateThreshold(initialThreshold);
  const detector = createDetector(threshold);
  function setThreshold(value) {
    threshold = validateThreshold(value);
    detector.setThreshold(threshold);
  }
  const cache = request === fetch && now === Date.now ? shared : create({ now });
  const coverage = new Map();
  const failures = new Map();
  let stopped = false;
  let busy = false;
  let timer;
  let lastScan = null;
  let lastAlert = null;
  let delivery = '';
  let notification = Promise.resolve();

  async function get(url, signal = AbortSignal.timeout(8000)) {
    const response = await request(url, { signal, redirect: 'error', cache: 'no-store' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response.json();
  }

  async function collect(market) {
    const data = await exchangeInfo(new URL(market.catalog), signal => get(market.catalog, signal),
      AbortSignal.timeout(8000), cache);
    const symbols = new Map(data.symbols.filter(item => (item.status ?? item.contractStatus) === 'TRADING')
      .map(({ symbol, pair, contractType }) => [symbol, { pair, contractType }]));
    if (!symbols.size) throw new Error('合约目录为空');
    const prices = await get(market.prices);
    if (!Array.isArray(prices)) throw new Error('合约行情格式异常');
    const time = now();
    return { symbols, prices, time };
  }

  async function deliver(alerts) {
    for (let offset = 0; offset < alerts.length && !stopped; offset += 2) {
      const batch = await Promise.all(alerts.slice(offset, offset + 2).map(async alert => {
        let analysis;
        if (now() - alert.time <= analysisMaxAge) {
          try { analysis = await analyze(alert, { request, now }); }
          catch { analysis = '方向 观望 · 补充行情请求失败'; }
        } else {
          analysis = '方向 观望 · 告警行情已过时';
        }
        if (now() - alert.time > analysisMaxAge) analysis = '方向 观望 · 告警行情已过时';
        return { ...alert, analysis };
      }));
      if (stopped) return;
      if (lastAlert === alerts[offset]) lastAlert = batch[0];
      const message = formatAlerts(batch);
      if (message.length <= maxMessageLength) await notify(message);
      else for (const alert of batch) {
        if (stopped) return;
        await notify(formatAlerts([alert]));
      }
    }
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
            await deliver(alerts);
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
