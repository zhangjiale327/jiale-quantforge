'use strict';

const byId = id => document.getElementById(id);
const localNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const integer = new Intl.NumberFormat('zh-CN');
const quantityFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 8 });
const priceFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 7 });
const percent = value => value === null ? '—' : `${(value * 100).toFixed(2)}%`;
const strategyPresets = QuantEngine.STRATEGIES;
const canvas = byId('chart');
const ctx = canvas.getContext('2d');
const pageSize = 6;
const day = 86400000;
const colors = { grid: '#2b312e', text: '#a1aca5', equity: '#c8f472', benchmark: '#91aaa1', drawdown: '#ff9292' };

let bars;
let dataset;
let result;
let chartMode = 'equity';
let selectedPoint = null;
let tradePage = 0;
let plot;
let uploadRequest = 0;
let binanceRequest;
let localMarketSettings;

function status(message, error = false) {
  byId('status').textContent = message;
  byId('status').classList.toggle('error', error);
}

function setDataset(data, name, synthetic, market) {
  bars = data;
  const start = market?.start ?? bars[0].date;
  const end = bars[bars.length - 1].date;
  dataset = { name, synthetic, rows: bars.length - (market?.warmup ?? 0), start, end };
  let source = synthetic ? '可复现的合成数据' : '本地文件';
  if (market) {
    source = `币安现货 · UTC · ${market.quote} 计价`;
    Object.assign(dataset, {
      source: 'binance-spot', interval: '1d', timeZone: 'UTC', symbol: market.symbol,
      baseAsset: market.base, quoteAsset: market.quote, warmupRows: market.warmup,
      requestedStart: market.requestedStart, quantityStep: market.quantityStep
    });
    localMarketSettings ??= { lot: byId('lot').value, periods: byId('periods').value };
    byId('lot').value = market.quantityStep;
    byId('periods').value = 365;
  } else if (localMarketSettings) {
    byId('lot').value = localMarketSettings.lot;
    byId('periods').value = localMarketSettings.periods;
    localMarketSettings = undefined;
  }
  byId('data-name').textContent = dataset.name;
  byId('data-meta').textContent = `${integer.format(dataset.rows)} 条日线 · ${source}`;
  byId('data-range').textContent = `${start} 至 ${end}`;
  byId('reset-data').hidden = synthetic;
  for (const [id, value] of [['start', start], ['end', end]]) {
    const field = byId(id);
    field.min = start;
    field.max = end;
    field.value = value;
  }
}

function binanceStatus(message, error = false) {
  byId('binance-status').textContent = message;
  byId('binance-status').classList.toggle('error', error);
}

function cancelBinanceRequest() {
  binanceRequest?.abort();
  binanceRequest = undefined;
  byId('load-binance').disabled = false;
  binanceStatus('');
}

async function loadBinance() {
  const request = new AbortController();
  const timer = setTimeout(() => request.abort(), 25000);
  binanceRequest = request;
  uploadRequest++;
  byId('load-binance').disabled = true;
  binanceStatus('正在获取币安日线…');

  try {
    const start = byId('binance-start').value;
    const market = await BinanceMarket.load({
      start, end: byId('binance-end').value, symbol: byId('binance-symbol').value, signal: request.signal
    });
    if (binanceRequest !== request) return;
    setDataset(market.bars, `${market.base}/${market.quote}`, false, { ...market, requestedStart: start });
    const message = market.start > start
      ? `此交易对的可用数据从 ${market.start} 开始。`
      : `已加载币安日线，含 ${market.warmup} 条预热行情。`;
    binanceStatus(message);
    runBacktest();
  } catch (error) {
    if (binanceRequest !== request) return;
    binanceStatus(request.signal.aborted ? '获取币安行情超时，请重试。' : error.message, true);
  } finally {
    clearTimeout(timer);
    if (binanceRequest === request) {
      binanceRequest = undefined;
      byId('load-binance').disabled = false;
    }
  }
}

function updateStrategy() {
  const preset = strategyPresets[byId('strategy').value];
  byId('strategy-description').textContent = preset.description;
  byId('period-settings').hidden = !preset.fast;
  for (const id of ['fast', 'slow']) {
    const field = byId(id);
    field.disabled = !preset[id];
    if (!preset[id]) continue;
    byId(`${id}-label`).textContent = preset[id][0];
    field.value = preset[id][1];
  }
}

function runBacktest() {
  const values = Object.fromEntries(['strategy', 'start', 'end'].map(id => [id, byId(id).value]));
  const numbers = Object.fromEntries(
    ['fast', 'slow', 'capital', 'fee', 'slippage', 'exposure', 'lot', 'periods']
      .map(id => [id, byId(id).disabled ? null : byId(id).valueAsNumber])
  );
  try {
    result = { dataset: { ...dataset }, ...QuantEngine.run(bars, { ...values, ...numbers }) };
    selectedPoint = null;
    tradePage = 0;
    renderResult();
    status(`完成 · ${integer.format(result.curve.length)} 条日线`);
  } catch (error) {
    status(error.message, true);
  }
}

function setMetric(id, value, formatter, colored = false) {
  const node = byId(id);
  node.textContent = value === null ? '—' : formatter(value);
  node.classList.toggle('positive', colored && value > 0);
  node.classList.toggle('negative', colored && value < 0);
}

function renderResult() {
  const { config, metrics, baseline, curve, dataset: runDataset } = result;
  setMetric('total-return', metrics.totalReturn, percent, true);
  setMetric('annual-return', metrics.annualReturn, percent, true);
  setMetric('max-drawdown', metrics.maxDrawdown, percent, true);
  setMetric('sharpe', metrics.sharpe, value => value.toFixed(2));
  byId('baseline-return').textContent = `买入持有 ${percent(baseline.totalReturn)}`;
  byId('annual-periods').textContent = `每年 ${config.periods} 条交易日`;
  byId('run-info').textContent = `${runDataset.name} · ${strategyPresets[config.strategy].label} · ${curve[0].date} 至 ${curve[curve.length - 1].date}`;
  byId('trade-summary').textContent = `${integer.format(metrics.orders)} 笔成交 · 手续费 ${localNumber.format(metrics.fees)} · 期末权益 ${localNumber.format(metrics.finalEquity)}`;
  byId('export-report').disabled = false;
  byId('export-trades').disabled = false;
  renderTrades();
  renderChart();
}

function renderTrades() {
  const latestFirst = result.trades.length - tradePage * pageSize;
  const page = result.trades.slice(Math.max(0, latestFirst - pageSize), latestFirst).reverse();
  const body = byId('trade-rows');
  body.replaceChildren();
  for (const trade of page) {
    const row = body.insertRow();
    const values = [trade.date, trade.signalDate || '—', trade.side === 'buy' ? '买入' : '卖出',
      priceFormat.format(trade.price), quantityFormat.format(trade.units), priceFormat.format(trade.commission)];
    for (const value of values) row.insertCell().textContent = value;
    row.cells[2].className = trade.side === 'buy' ? 'positive' : 'negative';
  }
  if (!page.length) {
    const cell = body.insertRow().insertCell();
    cell.colSpan = 6;
    cell.textContent = '此区间无成交。';
  }
  const pages = Math.ceil(result.trades.length / pageSize);
  byId('pagination').hidden = pages <= 1;
  byId('prev-page').disabled = tradePage === 0;
  byId('next-page').disabled = tradePage + 1 >= pages;
  byId('page-index').textContent = `${tradePage + 1} / ${pages}`;
}

function chartSeries() {
  return chartMode === 'equity'
    ? [['equity', '策略'], ['benchmark', '买入持有']]
    : [['drawdown', '策略回撤']];
}

function plotValue(point, key) {
  return key === 'drawdown' ? point[key] : point[key] / result.config.capital;
}

function updateChartLegend() {
  const { curve } = result;
  const point = curve[selectedPoint ?? curve.length - 1];
  const labels = document.createDocumentFragment();
  const date = document.createElement('span');
  date.textContent = point.date;
  labels.append(date);
  const description = [point.date];
  for (const [key, label] of chartSeries()) {
    const node = document.createElement('span');
    node.className = `legend-key ${key}`;
    const value = plotValue(point, key);
    node.textContent = `${label} ${key === 'drawdown' ? percent(value) : value.toFixed(3)}`;
    description.push(node.textContent);
    labels.append(node);
  }
  byId('chart-values').replaceChildren(labels);
  byId('chart-reading').textContent = description.join('，');
}

function renderChart() {
  if (!result || !ctx) return;
  const { curve } = result;
  const series = chartSeries();
  const isEquity = chartMode === 'equity';
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const scale = window.devicePixelRatio || 1;
  const drawWidth = Math.round(width * scale), drawHeight = Math.round(height * scale);
  if (canvas.width !== drawWidth) canvas.width = drawWidth;
  if (canvas.height !== drawHeight) canvas.height = drawHeight;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, height);
  let low = isEquity ? 1 : 0, high = low;
  for (const point of curve) {
    for (const [key] of series) {
      const value = plotValue(point, key);
      low = Math.min(low, value);
      high = Math.max(high, value);
    }
  }
  const padding = Math.max((high - low) * .08, .012);
  low -= padding;
  high += isEquity ? padding : 0;
  const tickLabels = Array.from({ length: 5 }, (_, line) => {
    const value = line === 4 ? low : high - (high - low) * line / 4;
    return isEquity ? priceFormat.format(value) : `${(value * 100).toFixed(1)}%`;
  });
  ctx.font = '11px monospace';
  const left = Math.min(width / 3, Math.ceil(Math.max(...tickLabels.map(label => ctx.measureText(label).width))) + 12);
  const right = width - 11, top = 10, bottom = height - 27;
  const x = index => left + (right - left) * index / (curve.length - 1);
  const y = value => top + (bottom - top) * (high - value) / (high - low);
  plot = { left, right };

  tickLabels.forEach((label, line) => {
    const yy = top + (bottom - top) * line / 4;
    ctx.strokeStyle = colors.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, yy);
    ctx.lineTo(right, yy);
    ctx.stroke();
    ctx.fillStyle = colors.text;
    ctx.fillText(label, 0, yy + 4);
  });
  const ticks = Math.min(curve.length, width < 510 ? 2 : 5);
  for (let tick = 0; tick < ticks; tick++) {
    const i = Math.round(tick * (curve.length - 1) / (ticks - 1));
    const label = curve[i].date;
    const xx = x(i) - ctx.measureText(label).width * (tick / (ticks - 1));
    ctx.fillText(label, xx, height - 8);
  }

  for (const [key] of [...series].reverse()) {
    ctx.beginPath();
    for (let i = 0; i < curve.length; i++) {
      const yy = y(plotValue(curve[i], key));
      if (i) ctx.lineTo(x(i), yy);
      else ctx.moveTo(x(i), yy);
    }
    if (key !== 'benchmark') {
      const gradient = ctx.createLinearGradient(0, top, 0, bottom);
      gradient.addColorStop(0, isEquity ? 'rgba(200,244,114,.18)' : 'rgba(255,146,146,.04)');
      gradient.addColorStop(1, isEquity ? 'rgba(200,244,114,.01)' : 'rgba(255,146,146,.24)');
      ctx.fillStyle = gradient;
      ctx.save();
      // 填充轮廓闭合到图表底部，描边仅保留数据曲线。
      const area = new Path2D();
      for (let i = 0; i < curve.length; i++) {
        const yy = y(plotValue(curve[i], key));
        if (i) area.lineTo(x(i), yy);
        else area.moveTo(x(i), yy);
      }
      area.lineTo(right, isEquity ? bottom : top);
      area.lineTo(left, isEquity ? bottom : top);
      area.closePath();
      ctx.fill(area);
      ctx.restore();
    }
    ctx.strokeStyle = colors[key];
    ctx.lineWidth = key === 'benchmark' ? 1.2 : 2;
    ctx.stroke();
  }

  if (selectedPoint !== null) {
    const xx = x(selectedPoint);
    ctx.beginPath();
    ctx.moveTo(xx, top);
    ctx.lineTo(xx, bottom);
    ctx.strokeStyle = colors.text;
    ctx.lineWidth = 1;
    ctx.stroke();
    for (const [key] of series) {
      ctx.beginPath();
      ctx.arc(xx, y(plotValue(curve[selectedPoint], key)), 3.5, 0, Math.PI * 2);
      ctx.fillStyle = colors[key];
      ctx.fill();
    }
  }
  updateChartLegend();
}

function download(content, type, suffix) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `quantforge-${result.config.strategy}-${result.config.end}.${suffix}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

byId('settings').addEventListener('submit', event => {
  event.preventDefault();
  runBacktest();
});
byId('settings').addEventListener('input', event => {
  if (event.target.id.startsWith('binance-')) {
    cancelBinanceRequest();
  } else if (event.target.id !== 'csv-file') {
    status('设置已修改，运行回测后更新结果。');
  }
});
byId('strategy').addEventListener('change', updateStrategy);
byId('load-binance').addEventListener('click', loadBinance);
byId('binance-symbol').addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  if (!binanceRequest) loadBinance();
});
byId('csv-file').addEventListener('change', async event => {
  const file = event.target.files[0];
  if (!file) return;
  cancelBinanceRequest();
  const request = ++uploadRequest;
  event.target.value = '';
  try {
    if (file.size > 8 * 1024 * 1024) throw new Error('CSV 大小须在 8 MB 以内。');
    const source = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    if (request !== uploadRequest) return;
    const data = QuantEngine.parseCsv(source);
    setDataset(data, file.name, false);
    runBacktest();
  } catch (error) {
    if (request === uploadRequest) status(`导入失败。 ${error.message}`, true);
  }
});
byId('reset-data').addEventListener('click', () => {
  cancelBinanceRequest();
  uploadRequest++;
  setDataset(QuantEngine.demoBars(), '合成示例行情', true);
  runBacktest();
});
byId('export-report').addEventListener('click', () => {
  download(JSON.stringify(result, null, 2), 'application/json', 'json');
});
byId('export-trades').addEventListener('click', () => {
  const fields = ['date', 'signalDate', 'side', 'price', 'units', 'commission', 'cash'];
  const records = result.trades.map(trade => fields.map(field => trade[field]).join(','));
  download([fields.join(','), ...records].join('\r\n'), 'text/csv', 'csv');
});
byId('prev-page').addEventListener('click', () => {
  tradePage--;
  renderTrades();
});
byId('next-page').addEventListener('click', () => {
  tradePage++;
  renderTrades();
});
for (const button of document.querySelectorAll('[data-chart]')) {
  button.addEventListener('click', () => {
    chartMode = button.dataset.chart;
    for (const sibling of document.querySelectorAll('[data-chart]')) {
      sibling.setAttribute('aria-pressed', String(sibling === button));
    }
    renderChart();
  });
}
canvas.addEventListener('pointermove', event => {
  if (!plot) return;
  const proportion = Math.max(0, Math.min(1, (event.offsetX - plot.left) / (plot.right - plot.left)));
  const index = Math.round(proportion * (result.curve.length - 1));
  if (index !== selectedPoint) {
    selectedPoint = index;
    renderChart();
  }
});
canvas.addEventListener('pointerleave', () => {
  selectedPoint = null;
  renderChart();
});
canvas.addEventListener('keydown', event => {
  const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (!step || !result) return;
  event.preventDefault();
  const last = result.curve.length - 1;
  selectedPoint = Math.max(0, Math.min(last, (selectedPoint ?? last) + step));
  renderChart();
});
new ResizeObserver(renderChart).observe(canvas);

const previousDay = BinanceMarket.lastClosedDay();
byId('binance-start').value = new Date(Date.parse(previousDay) - 364 * day).toISOString().slice(0, 10);
byId('binance-end').value = previousDay;
byId('binance-start').max = previousDay;
byId('binance-end').max = previousDay;

setDataset(QuantEngine.demoBars(), '合成示例行情', true);
updateStrategy();
runBacktest();
