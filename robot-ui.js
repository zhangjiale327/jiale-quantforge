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
let riskMode;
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
  const scalp = strategy === 'ai_scalp';
  get('periods').hidden = strategy === 'hold' || scalp || !!definition;
  get('scalp-summary').hidden = !scalp;
  get('robot-capital-label').textContent = scalp ? '总资金（USDT）' : '单币资金（USDT）';
  get('robot-exposure-label').textContent = scalp ? '单笔上限（%）' : '保证金预算（%）';
  fields.exposure.max = scalp ? 10 : 100;
  fields.leverage.readOnly = scalp;
  if (scalp) {
    fields.leverage.value = 1;
    if (fields.exposure.valueAsNumber > 10) fields.exposure.value = 10;
  }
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
  get('universe-note').hidden = !scalp;
  get('search-market').hidden = scalp;
  get('watchlist').hidden = scalp;
  fields.symbols.required = !scalp;
  if (fields.universe) fields.universe.value = scalp ? 'all' : 'watch';
  if (!state) return;
  const values = settings();
  get('selected-symbols').textContent = scalp ? '币安全部 USDT 永续'
    : values.symbols.length ? values.symbols.join('、') : '尚未选择合约';
  const changed = Object.keys(values).some(key => key !== 'threshold' && !Object.hasOwn(state.riskDefaults?.daily || {}, key) &&
    JSON.stringify(values[key]) !== JSON.stringify(state.settings[key]));
  get('account-change').hidden = !state.lastScan || !changed;
}

function settings() {
  const values = {};
  for (const key of Object.keys(state.settings)) {
    if (key === 'definition') continue;
    const field = fields.namedItem(key);
    if (!field) continue;
    values[key] = field.type === 'number' ? field.valueAsNumber : field.value;
  }
  values.symbols = values.symbols.toUpperCase().trim().split(/[，,\s]+/).filter(Boolean);
  values.universe = values.strategy === 'ai_scalp' ? 'all' : 'watch';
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
  const symbols = state.settings.universe === 'all'
    ? Object.keys(state.positions).sort((a, b) =>
      Number(Boolean(state.positions[b]?.account.units)) - Number(Boolean(state.positions[a]?.account.units)) || a.localeCompare(b))
    : state.settings.symbols;
  if (!symbols.length) {
    const row = table.insertRow();
    const empty = row.insertCell();
    empty.colSpan = 6;
    empty.textContent = state.settings.universe === 'all'
      ? (state.running ? '正在从币安全市场筛选可开仓合约' : '启动后将扫描币安全部 USDT 永续')
      : (state.running ? '等待行情' : '等待启动');
  }
  for (const symbol of symbols) {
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
    const profit = (position.realized || 0) + account.equity - (position.allocation || 0);
    row.insertCell().textContent = money.format(state.portfolio ? profit : account.equity);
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
    (filter === 'paper' && ['liquidation', 'fill', 'skip', 'risk'].includes(event.type)));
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
    if (event.type === 'liquidation' || event.type === 'risk') detail.className = 'negative';
    const meta = document.createElement('small');
    const delivery = event.delivery?.map(channel => channel.name + (channel.sent ? '已发送' : '推送失败')) || [];
    const metrics = Number.isFinite(event.equity) ? ['组合权益 ' + money.format(event.equity) + ' USDT'] :
      [`现价 ${qty.format(event.price)} USDT`, '24h ' + signed(event.changePct)];
    meta.textContent = [...metrics, ...delivery].join(' · ');
    detail.append(meta);
    if (event.decisionId) {
      const button = document.createElement('button');
      button.className = 'text-button';
      button.textContent = '查看复盘';
      button.onclick = () => showDecision(event.decisionId);
      detail.append(button);
    }
    item.append(stamp, symbol, detail);
    list.append(item);
  }
}

function renderRisk() {
  const risk = state.risk;
  const node = get('risk-status');
  if (!risk || !node) return;
  const { dailyLossLimitUsdt, maxDrawdownPct } = state.settings;
  const daily = money.format(risk.dailyLoss) + (dailyLossLimitUsdt ? ' / ' + dailyLossLimitUsdt + ' USDT' : ' USDT（限制关闭）');
  const drawdown = risk.drawdownPct.toFixed(2) + '%' + (maxDrawdownPct ? ' / ' + maxDrawdownPct + '%' : '（限制关闭）');
  node.classList.toggle('negative', risk.halted);
  const status = [risk.day + ' UTC 亏损 ' + daily, '权益回撤 ' + drawdown];
  if (risk.halted) {
    status.unshift('⚠️ 风控已熔断 · ' + risk.reason);
    if (risk.pending?.length) status.push('等待行情平仓 ' + risk.pending.join('、'));
    else status.push(state.resumeBlock || '可手动恢复。若触及回撤上限，将从当前权益重新计算回撤。');
  }
  node.textContent = status.join(' · ');
}

function expireSetups() {
  for (const item of get('chat-log').querySelectorAll('[data-expires]')) {
    if (Date.now() < Number(item.dataset.expires)) continue;
    delete item.dataset.expires;
    item.className = 'chat-item setup wait';
    item.querySelector('strong').textContent = item.dataset.pair + ' · 参考已过期';
    item.querySelector('p').textContent = '请重新查询最新行情和入场条件。';
  }
}

function renderAi() {
  expireSetups();
  const info = state.ai || { enabled: false, results: [] };
  const list = get('ai-results');
  const enabled = info.enabled && info.provider === 'cursor-cli';
  get('model-state').textContent = enabled
    ? (info.model || 'Cursor CLI') + ' · 今日调用 ' + info.attempts + '/' + info.dailyLimit + ' · 与自动解读共享'
    : '本机查询模式 · 未启用真实模型';
  list.replaceChildren();
  get('ai-status').textContent = info.enabled
    ? `已开启 · 今日尝试 ${info.attempts || 0}/${info.dailyLimit || 100} 次 · 群通知${info.notify ? '开启' : '关闭'}`
    : '默认关闭。开启后仅解释涨跌提醒和策略信号，不参与交易决策。';
  const results = info.results || [];
  if (!results.length) {
    const item = document.createElement('li');
    item.className = 'empty';
    item.textContent = info.enabled ? '暂无解读。出现涨跌提醒或策略信号后才会分析。' : 'AI 解读未启用。';
    list.append(item);
    return;
  }
  for (const result of results) {
    const item = document.createElement('li');
    const stamp = document.createElement('time');
    stamp.textContent = dateTime(result.eventTime);
    const symbol = document.createElement('strong');
    symbol.textContent = result.symbol;
    const detail = document.createElement('div');
    if (result.status === 'ready' && result.output) {
      detail.textContent = result.output.summary;
      const risk = document.createElement('small');
      risk.textContent = '风险：' + result.output.risk + (result.output.missing ? ' · 缺失：' + result.output.missing : '');
      detail.append(risk);
    } else {
      detail.textContent = result.reason || '解读失败';
      detail.className = 'negative';
    }
    const meta = document.createElement('small');
    meta.textContent = '生成于 ' + dateTime(result.generatedAt) + ' · ' +
      (result.status === 'ready' ? '已完成' : result.status === 'skipped' ? '已跳过' : '失败');
    detail.append(meta);
    item.append(stamp, symbol, detail);
    list.append(item);
  }
}

let decisionVersion, nextDecision, pageRequest = 0, reviewId;

async function decisionRequest(path, body) {
  const response = await fetch('/api/decisions' + path, body ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
  } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '读取决策记录失败');
  return data;
}

function reviewNode(parent, tag, text, className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  parent.append(node);
  return node;
}

async function decisionPage(before = null) {
  const request = ++pageRequest;
  const list = get('decision-list');
  const more = get('older-decisions');
  more.disabled = true;
  try {
    const page = await decisionRequest(before ? '?before=' + encodeURIComponent(before) : '');
    if (request !== pageRequest) return;
    if (!before) list.replaceChildren();
    get('decision-caption').textContent = 'AI 短线 · 本机保存 ' + page.total + ' 轮，最多 500 轮';
    if (!page.items.length && !before) {
      reviewNode(list, 'li', '暂无记录。AI 短线有新决策、开仓受限或平仓后会在这里显示。', 'empty');
    }
    for (const item of page.items) {
      const li = reviewNode(list, 'li', '');
      const button = reviewNode(li, 'button', '');
      button.type = 'button';
      reviewNode(button, 'time', dateTime(item.time));
      reviewNode(button, 'strong', item.symbols.join(' · ') || '组合');
      reviewNode(button, 'span', item.outcome);
      reviewNode(button, 'span', '查看 ›', 'positive');
      button.onclick = () => showDecision(item.id);
    }
    nextDecision = page.next;
    more.hidden = !nextDecision;
  } catch {
    if (request === pageRequest) get('decision-caption').textContent = '无法读取记录，请点击刷新重试。';
  } finally {
    if (request === pageRequest) more.disabled = false;
  }
}

function renderDecisions(status) {
  get('decision-panel').hidden = !status;
  if (!status) return;
  get('decision-warning').hidden = !status.warning;
  get('decision-warning').textContent = status.warning;
  if (decisionVersion !== status.latest) {
    decisionVersion = status.latest;
    decisionPage();
  }
}

function reviewDetails(parent, label, value) {
  const details = reviewNode(parent, 'details', '');
  reviewNode(details, 'summary', label);
  reviewNode(details, 'pre', typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function renderReview(record) {
  const { input, result, call, model } = record;
  const panel = get('review-content');
  panel.replaceChildren();
  get('review-heading').textContent = '决策复盘 · ' + dateTime(record.time);
  get('review-model').textContent = [model.provider, model.model, record.promptVersion,
    call ? '耗时 ' + (call.durationMs / 1000).toFixed(2) + ' 秒' : '本轮未询问模型'].filter(Boolean).join(' · ');
  if (!record.applied) reviewNode(panel, 'p', '等待期间已暂停，以下模拟结果未写入账本。', 'negative');
  if (call?.error) reviewNode(panel, 'p', '模型请求失败 · ' + call.error, 'negative');
  const risk = result.risk;
  reviewNode(panel, 'p', '总权益 ' + qty.format(input.portfolio.equity) + ' → ' + qty.format(result.portfolio.equity) +
    ' USDT · 单日亏损 ' + qty.format(risk.dailyLoss) + ' USDT · 回撤 ' + risk.drawdownPct.toFixed(2) + '%');
  if (risk.halted) reviewNode(panel, 'p', '风控熔断 · ' + risk.reason, 'negative');
  const actions = { long: '做多', short: '做空', skip: '跳过' };
  const events = [...result.events].reverse();
  for (const symbol of new Set([...Object.keys(record.quotes), ...Object.keys(result.errors)])) {
    const check = result.checks[symbol];
    const decision = call?.decisions?.[symbol];
    const trades = events.filter(e => e.symbol === symbol && (e.trade || e.risk || (e.type === 'decision' && !e.decision)));
    if (!check && !decision && !trades.length && !result.errors[symbol]) continue;
    const row = reviewNode(panel, 'div', '', 'review-row');
    const direction = decision ? '模型选择' + actions[decision.action] : result.errors[symbol] ? '行情缺失' : '本机规则';
    reviewNode(row, 'strong', symbol + ' · ' + direction, decision?.action === 'long' ? 'positive' :
      decision?.action === 'short' ? 'negative' : '');
    if (decision) reviewNode(row, 'p', decision.reason);
    if (check && check.reason !== decision?.reason) {
      reviewNode(row, 'p', check.reason + (check.budget != null ? ' · 预算 ' + qty.format(check.budget) + ' USDT' : ''));
    }
    if (result.errors[symbol]) reviewNode(row, 'p', result.errors[symbol]);
    for (const item of trades) reviewNode(row, 'p', item.message +
      (item.trade ? ' · 手续费 ' + qty.format(item.trade.commission) + ' USDT' : ''));
  }
  if (call) reviewDetails(panel, '当时发送的提示词', call.prompt);
  if (call?.response) reviewDetails(panel, '模型原始回复（已通过校验）', call.response);
  if (record.universe?.board) reviewDetails(panel, '候选合约筛选数据', record.universe);
  reviewDetails(panel, '行情、K 线与交易规则', record.quotes);
  reviewDetails(panel, '策略参数、账户与风控快照', input);
  reviewDetails(panel, '执行检查、成交和最终持仓', result);
  reviewDetails(panel, '记录编号与版本', { id: record.id, engine: record.engine, schema: record.schema });
}

async function showDecision(id) {
  reviewId = id;
  const dialog = get('decision-dialog');
  get('review-heading').textContent = '决策复盘';
  get('review-model').textContent = '';
  get('review-content').textContent = '读取本机记录中…';
  get('replay-status').textContent = '';
  get('replay').disabled = true;
  const download = get('export-decision');
  download.hidden = true;
  dialog.showModal();
  dialog.scrollTop = 0;
  try {
    const record = await decisionRequest('/' + encodeURIComponent(id));
    if (id !== reviewId) return;
    renderReview(record);
    get('replay-status').textContent = '使用当时的回复重新计算，不调用模型、不改写账本。';
    get('replay').disabled = false;
    download.href = URL.createObjectURL(new Blob([JSON.stringify(record, null, 2)], { type: 'application/json' }));
    download.download = 'quantforge-' + id + '.json';
    download.hidden = false;
  } catch (error) {
    if (id === reviewId) get('review-content').textContent = error.message;
  }
}

get('replay').onclick = async () => {
  const id = reviewId;
  const status = get('replay-status');
  get('replay').disabled = true;
  status.textContent = '正在核对本轮决策…';
  try {
    const data = await decisionRequest('/replay', { id });
    if (id !== reviewId) return;
    status.textContent = (data.sameEngine ? '' : '引擎版本已变化。') + (data.matched
      ? '回放一致 · 模型输入、决策、成交、持仓、权益与风控均吻合。'
      : '回放存在差异 · ' + data.differences.join('、'));
    if (!data.matched) {
      get('review-content').querySelector('.recalculated')?.remove();
      reviewDetails(get('review-content'), '本次回放结果', data.result);
      get('review-content').lastElementChild.classList.add('recalculated');
    }
  } catch (error) {
    if (id === reviewId) status.textContent = '回放失败 · ' + error.message;
  } finally {
    if (id === reviewId) get('replay').disabled = false;
  }
};
get('reload-decisions').onclick = () => decisionPage();
get('older-decisions').onclick = () => decisionPage(nextDecision);
get('close-review').onclick = () => get('decision-dialog').close();
get('decision-dialog').onclose = () => {
  reviewId = null;
  const link = get('export-decision');
  if (link.href) URL.revokeObjectURL(link.href);
  link.removeAttribute('href');
  get('review-content').replaceChildren();
};

function render(data) {
  const reset = !state || state.running !== data.running ||
    JSON.stringify(data.settings) !== JSON.stringify(state.settings);
  state = data;
  get('offline').hidden = true;
  get('dashboard').hidden = false;
  get('state').textContent = data.risk?.halted ? '风控已熔断' : !data.running ? '已暂停' : data.busy ? '正在扫描' : '运行中';
  get('state').dataset.running = String(data.running);
  get('toggle').textContent = data.running ? '暂停机器人' : data.risk?.halted ? '手动恢复模拟盘' : '启动模拟盘';
  get('toggle').disabled = !data.running && (data.busy || data.risk?.pending?.length > 0);
  get('reset-paper').disabled = data.busy || data.risk?.pending?.length > 0;
  get('inputs').disabled = data.running;
  get('channels').textContent = ['站内告警', ...data.channels].join(' · ');
  const shared = data.portfolio;
  get('shared-portfolio').hidden = !shared;
  get('robot-signal-label').textContent = shared ? '模型方向' : '日线信号';
  get('robot-equity-label').textContent = shared ? '累计盈亏（USDT）' : '权益（USDT）';
  if (shared) {
    get('shared-equity').textContent = money.format(shared.equity);
    get('shared-cash').textContent = money.format(shared.cash);
    get('shared-profit').textContent = money.format(shared.realized);
  }
  get('last-scan').textContent = data.lastScan ? '最近扫描 ' + dateTime(data.lastScan) : '启动后将获取公开行情。';
  const errors = Object.entries(data.errors).map(([symbol, message]) => symbol + ' ' + message);
  get('feed-error').hidden = !errors.length;
  get('feed-error').textContent = errors.join(' · ') + ' 有错误的币种保留上次成功快照。';
  if (reset) {
    riskMode = data.settings.strategy === 'ai_scalp' ? 'scalp' : 'daily';
    loadStrategies(data.settings.definition);
    for (const [key, value] of Object.entries(data.settings)) {
      if (key === 'definition') continue;
      const field = fields.namedItem(key);
      if (!field) continue;
      field.value = key === 'symbols' ? value.join(', ') : value;
    }
    updateFields();
  }
  renderPositions();
  renderRisk();
  renderDecisions(data.decisions);
  renderAi();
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
fields.strategy.addEventListener('change', () => {
  const mode = fields.strategy.value === 'ai_scalp' ? 'scalp' : 'daily';
  if (state?.riskDefaults && mode !== riskMode) {
    for (const [key, value] of Object.entries(state.riskDefaults[mode])) {
      if (fields[key].valueAsNumber === state.riskDefaults[riskMode][key]) fields[key].value = value;
    }
    riskMode = mode;
  }
  if (fields.strategy.value === 'ai_scalp' && state?.settings.strategy !== 'ai_scalp') {
    fields.capital.value = 100;
    fields.exposure.value = 10;
    fields.leverage.value = 1;
  }
  updateFields();
});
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
    get('toggle').disabled = !state.running && (state.busy || state.risk?.pending?.length > 0);
  }
});
get('reset-paper').onclick = async () => {
  if (changing || !confirm('将归档当前模拟账本，清空持仓和盈亏后按当前策略重新开始。确定吗？')) return;
  changing = true;
  get('reset-paper').disabled = true;
  try {
    if (state.running) await refresh('/pause');
    await refresh('/reset');
    if (!state.running) await refresh('/start');
  } finally {
    changing = false;
    get('reset-paper').disabled = state.busy || state.risk?.pending?.length > 0;
  }
};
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

const chatSessionKey = 'quantforge.assistant.session.v1';
function browserSession() {
  const fresh = crypto.randomUUID();
  if (location.origin !== 'http://127.0.0.1:8768') return fresh;
  try {
    const previous = localStorage.getItem(chatSessionKey);
    if (/^[a-f0-9-]{36}$/.test(previous)) return previous;
    localStorage.setItem(chatSessionKey, fresh);
  } catch { /* Storage blocked: keep this page usable with a temporary session. */ }
  return fresh;
}
const session = browserSession();
const chat = get('chat-log');
const question = get('question');
let asking = false;

function message(label, value, type) {
  const item = document.createElement('div');
  item.className = 'chat-item ' + type;
  const title = document.createElement('strong');
  title.textContent = label;
  const body = document.createElement('p');
  body.textContent = value;
  item.append(title, body);
  chat.append(item);
  while (chat.children.length > 60) chat.firstElementChild.remove();
  chat.scrollTop = chat.scrollHeight;
  return item;
}

async function restoreChat() {
  if (location.origin !== 'http://127.0.0.1:8768') return;
  try {
    const response = await fetch('/api/assistant/history', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session }), signal: AbortSignal.timeout(5000)
    });
    if (!response.ok || asking || chat.childElementCount) return;
    const { turns, ttlMinutes, maxTurns, warning } = await response.json();
    if (asking || chat.childElementCount) return;
    get('chat-memory').textContent = '本机保留最近 ' + (maxTurns || 24) + ' 轮摘要，闲置 ' + ttlMinutes + ' 分钟后自动清除。';
    for (const turn of turns) {
      message('你 · ' + dateTime(turn.time), turn.question, 'user');
      message('历史摘要', turn.summary || '已查询 ' + turn.topic + '，请重新查询最新数据。', 'facts');
    }
    if (turns.length) message('QuantForge', '已恢复上次对话，历史内容仅供回顾。行情与入场位置请重新查询。', 'warning');
    if (warning) message('提示', warning, 'warning');
  } catch { /* A slow history request should never block sending a question. */ }
}

restoreChat();

async function askAssistant(content) {
  if (!content || asking) return;
  if (/^(仓位分析|分析我的仓位|分析当前仓位|截图分析|仓位\s.+)$/.test(content)) {
    question.value = '';
    if (get('position-review').hidden) {
      message('提示', '请重启本机服务并刷新页面后使用仓位分析。', 'warning');
      return;
    }
    get('position-review').open = true;
    get('position-file').focus();
    return;
  }
  const clear = content === '清空对话';
  if (clear) get('position-clear').click();
  asking = true;
  for (const button of get('assistant').querySelectorAll('#ask, #clear-chat, #examples button')) button.disabled = true;
  if (!clear) {
    message('你', content, 'user');
    question.value = '';
  }
  const pending = message('QuantForge', clear ? '🧹 正在清除上下文…' : '💭 正在核对数据，请稍候…', 'pending');
  try {
    const response = await fetch('/api/assistant', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session, question: content }), signal: AbortSignal.timeout(175000)
    });
    const data = await response.json();
    if (!response.ok) { message('未完成', data.error, 'warning'); return; }
    if (clear) chat.replaceChildren();
    if (data.facts.length) message(data.routed ? '🤖 AI 识别 · 本机查询' : '📊 本机查询', data.facts.join('\n'), 'facts');
    if (data.analysis) {
      const { summary, risk, missing } = data.analysis;
      if (data.chat || !risk) message('💬 助手', [summary, missing && '🔎 补充 · ' + missing].filter(Boolean).join('\n'), 'analysis');
      else message('💡 AI 解读', [summary, '⚠️ 风险 · ' + risk, missing && '🔎 缺少信息 · ' + missing].filter(Boolean).join('\n'), 'analysis');
    }
    if (data.notice) message('ℹ️ 提示', data.notice, 'warning');
    for (const setup of data.setups || []) {
      const item = message(setup.title, setup.detail, 'setup ' + setup.side);
      if (setup.expiresAt) {
        item.dataset.expires = setup.expiresAt;
        item.dataset.pair = setup.pair;
      }
    }
    expireSetups();
  } catch {
    message('未完成', '助手请求超时或服务离线，请检查本机服务。', 'warning');
  } finally {
    pending.remove();
    asking = false;
    for (const button of get('assistant').querySelectorAll('#ask, #clear-chat, #examples button')) button.disabled = false;
    question.focus({ preventScroll: true });
  }
}

get('examples').onclick = event => {
  if (event.target.tagName === 'BUTTON') { question.value = event.target.textContent; question.focus(); }
};
get('ask-form').onsubmit = event => { event.preventDefault(); askAssistant(question.value.trim()); };
get('clear-chat').onclick = () => askAssistant('清空对话');
