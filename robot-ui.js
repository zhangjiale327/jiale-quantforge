'use strict';

const get = id => document.getElementById(id);
const form = get('settings');
const fields = form.elements;
const money = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const qty = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 8 });
const targetLabels = { '1': '做多', '0': '空仓', '-1': '做空' };
const dateTime = time => new Date(time).toLocaleString('zh-CN', { hour12: false });
const signed = value => (value > 0 ? '+' : '') + value.toFixed(2) + '%';
let state;
let visibleCount = 20;
let changing = false;
let requestId = 0;

const definitions = new Map();

function loadStrategies(active) {
  definitions.clear();
  for (const option of fields.strategy.querySelectorAll('[data-custom]')) option.remove();
  function add(key, definition, label) {
    definitions.set(key, definition);
    const option = new Option(label, key);
    option.dataset.custom = 'true';
    fields.strategy.add(option);
  }
  if (active) add('custom', active, active.name + ' · 已保存快照');
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith('quantforge.strategy.v1.')) continue;
      try {
        const definition = JSON.parse(localStorage.getItem(key));
        StrategyRules.validate(definition);
        if (JSON.stringify(definition) !== JSON.stringify(active)) add(key, definition, definition.name);
      } catch {
        get('problem').textContent = '已跳过无效的策略工厂记录。';
      }
    }
  } catch {
    get('problem').textContent = '浏览器未允许读取本地策略。';
  }
}

function updateFields() {
  const strategy = fields.strategy.value;
  const definition = definitions.get(strategy);
  get('periods').hidden = strategy === 'hold' || !!definition;
  fields.exposure.readOnly = !!definition;
  get('custom-summary').hidden = !definition;
  if (definition) {
    fields.exposure.value = definition.exposure;
    const risk = [definition.stopLoss && '止损 ' + definition.stopLoss + '%',
      definition.takeProfit && '止盈 ' + definition.takeProfit + '%'].filter(Boolean);
    get('custom-summary').textContent = ['保证金预算跟随策略', ...risk].join(' · ');
  }
  get('short-period').textContent = strategy === 'sma' ? '快线周期' : '退出通道';
  get('long-period').textContent = strategy === 'sma' ? '慢线周期' : '入场通道';
  fields.fast.disabled = fields.slow.disabled = get('periods').hidden;
  if (!state) return;
  const values = settings();
  get('selected-symbols').textContent = values.symbols.length
    ? values.symbols.join('、') : '尚未选择合约';
  const changed = Object.keys(values).some(key => key !== 'threshold' &&
    JSON.stringify(values[key]) !== JSON.stringify(state.settings[key]));
  get('account-change').hidden = !state.lastScan || !changed;
}

function settings() {
  const values = {};
  for (const key of Object.keys(state.settings)) {
    if (key === 'definition') continue;
    const field = fields.namedItem(key);
    values[key] = field.type === 'number' ? field.valueAsNumber : field.value;
  }
  values.symbols = values.symbols.toUpperCase().trim().split(/[，,\s]+/).filter(Boolean);
  if (definitions.has(values.strategy)) {
    values.definition = definitions.get(values.strategy);
    values.strategy = 'custom';
  }
  return values;
}

function renderPositions() {
  const table = get('positions');
  table.replaceChildren();
  get('reasons').replaceChildren();
  for (const symbol of state.settings.symbols) {
    const row = table.insertRow();
    const position = state.positions[symbol];
    row.insertCell().textContent = symbol;
    if (!position) {
      const empty = row.insertCell();
      empty.colSpan = 5;
      empty.textContent = state.running ? '等待行情' : '等待启动';
      continue;
    }
    const { price, signal, account, changePct, reason, funding } = position;
    row.insertCell().textContent = qty.format(price);
    const change = row.insertCell();
    change.textContent = signed(changePct);
    change.className = changePct > 0 ? 'positive' : changePct < 0 ? 'negative' : '';
    row.insertCell().textContent = targetLabels[signal.target];
    const holding = account.units ? (account.units > 0 ? '多 ' : '空 ') + qty.format(Math.abs(account.units)) : '空仓';
    row.insertCell().textContent = account.liquidated ? '已强平' : holding;
    row.insertCell().textContent = money.format(account.equity);
    const detail = document.createElement('p');
    detail.textContent = `${symbol} · ${signal.date} · ${reason} · 资金费 ${qty.format(funding)} USDT`;
    get('reasons').append(detail);
  }
}

function renderEvents() {
  const filter = get('filter').value;
  const list = get('events');
  list.replaceChildren();
  const events = state.events.filter(event => filter === 'all' || filter === event.type ||
    (filter === 'paper' && ['liquidation', 'fill', 'skip'].includes(event.type)));
  get('more').hidden = events.length <= visibleCount;
  if (!events.length) {
    const item = document.createElement('li');
    item.className = 'empty';
    item.textContent = '暂无匹配的记录';
    list.append(item);
  }
  for (const event of events.slice(0, visibleCount)) {
    const item = document.createElement('li');
    const stamp = document.createElement('time');
    stamp.textContent = dateTime(event.time);
    const symbol = document.createElement('strong');
    symbol.textContent = event.symbol;
    const detail = document.createElement('div');
    detail.textContent = event.message;
    if (event.type === 'liquidation') detail.className = 'negative';
    const meta = document.createElement('small');
    const delivery = event.delivery?.map(channel => channel.name + (channel.sent ? '已发送' : '推送失败')) || [];
    meta.textContent = [`现价 ${qty.format(event.price)} USDT`, '24h ' + signed(event.changePct), ...delivery].join(' · ');
    detail.append(meta);
    item.append(stamp, symbol, detail);
    list.append(item);
  }
}

function render(data) {
  const reset = !state || state.running !== data.running ||
    JSON.stringify(data.settings) !== JSON.stringify(state.settings);
  state = data;
  get('offline').hidden = true;
  get('dashboard').hidden = false;
  get('state').textContent = !data.running ? '已暂停' : data.busy ? '正在扫描' : '运行中';
  get('state').dataset.running = String(data.running);
  get('toggle').textContent = data.running ? '暂停机器人' : '启动模拟盘';
  get('toggle').disabled = !data.running && data.busy;
  get('inputs').disabled = data.running;
  get('channels').textContent = ['站内告警', ...data.channels].join(' · ');
  get('last-scan').textContent = data.lastScan ? '最近扫描 ' + dateTime(data.lastScan) : '启动后将获取公开行情。';
  const errors = Object.entries(data.errors).map(([symbol, message]) => symbol + ' ' + message);
  get('feed-error').hidden = !errors.length;
  get('feed-error').textContent = errors.join(' · ') + ' 有错误的币种保留上次成功快照。';
  if (reset) {
    loadStrategies(data.settings.definition);
    for (const [key, value] of Object.entries(data.settings)) {
      if (key === 'definition') continue;
      fields.namedItem(key).value = key === 'symbols' ? value.join(', ') : value;
    }
    updateFields();
  }
  renderPositions();
  renderEvents();
}

async function refresh(action = '') {
  const id = ++requestId;
  const options = action ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(action === '/start' ? settings() : {})
  } : {};
  try {
    const response = await fetch('/api/robot' + action, options);
    const data = await response.json();
    if (id !== requestId) return;
    if (!response.ok) {
      get('problem').textContent = data.error;
      return;
    }
    if (action) get('problem').textContent = '';
    render(data);
  } catch {
    if (id !== requestId) return;
    get('state').textContent = '服务离线';
    get('offline').hidden = false;
    get('dashboard').hidden = true;
  }
}

MarketPicker.bind(get('search-market'), {
  market: () => 'perpetual',
  selected: () => fields.symbols.value.toUpperCase().trim().split(/[，,\s]+/).filter(Boolean),
  limit: 10,
  select(symbols) {
    fields.symbols.value = symbols.join(', ');
    fields.symbols.dispatchEvent(new Event('input', { bubbles: true }));
  }
});
form.addEventListener('invalid', event => {
  const details = event.target.closest('details');
  if (details) details.open = true;
}, true);
form.addEventListener('input', updateFields);
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (changing) return;
  changing = true;
  get('toggle').disabled = true;
  try {
    await refresh(state.running ? '/pause' : '/start');
  } finally {
    changing = false;
    get('toggle').disabled = !state.running && state.busy;
  }
});
get('filter').addEventListener('change', () => {
  visibleCount = 20;
  renderEvents();
});
get('more').addEventListener('click', () => {
  visibleCount += 20;
  renderEvents();
});

if (location.origin === 'http://127.0.0.1:8768') {
  refresh();
  setInterval(() => { if (!changing) refresh(); }, 3000);
} else {
  get('state').textContent = '本机运行';
  get('offline').hidden = false;
}
