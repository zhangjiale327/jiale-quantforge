'use strict';

function createStrategyStudio() {
  const { indicators, operators, maxRules, describeGroup, validate } = StrategyRules;
  const prefix = 'quantforge.strategy.v1.';
  const saved = new Map();
  const selector = byId('strategy');
  const builder = byId('builder');
  const sides = ['entry', 'exit', 'shortEntry', 'shortExit'];
  let scope = 'all';
  let storageNotice = '';
  let editing;
  let dirty = false;
  let previewTimer;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function action(label, className, onClick) {
    const button = element('button', className, label);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  function loadLibrary() {
    saved.clear();
    storageNotice = '';
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(prefix)) continue;
        try {
          const definition = JSON.parse(localStorage.getItem(key));
          validate(definition);
          saved.set(key, definition);
        } catch {
          storageNotice = '有损坏的策略记录，已跳过。';
        }
      }
    } catch {
      storageNotice = '浏览器禁止本地存储，仍可预览策略。';
    }
  }

  function populateSelector() {
    const current = selector.value;
    selector.replaceChildren();
    for (const [id, preset] of Object.entries(strategyPresets)) {
      const contractHold = id === 'hold' && byId('binance-market').value === 'perpetual';
      selector.add(new Option(contractHold ? '开仓持有' : preset.label, id));
    }
    for (const [id, definition] of saved) {
      selector.add(new Option(definition.name, id));
    }
    if (saved.has(current) || Object.hasOwn(strategyPresets, current)) selector.value = current;
  }

  function refreshLibrary() {
    const previous = saved.get(selector.value);
    loadLibrary();
    populateSelector();
    if (JSON.stringify(previous) !== JSON.stringify(saved.get(selector.value))) {
      updateStrategy();
      runBacktest();
    } else {
      refresh();
    }
  }

  function checkRevision(id, original) {
    const stored = localStorage.getItem(id);
    if (stored !== JSON.stringify(original)) {
      throw new Error('该策略已在其他页面修改或删除。请回到策略中心重新打开。');
    }
  }

  function removeStrategy(id, definition) {
    if (!confirm(`确定删除「${definition.name}」吗？`)) return;
    try {
      checkRevision(id, definition);
      localStorage.removeItem(id);
      if (editing?.id === id) resetDraft();
      refreshLibrary();
    } catch (error) {
      byId('catalog-status').textContent = error.message;
    }
  }

  function save(event) {
    event.preventDefault();
    const errorNode = byId('save-error');
    errorNode.textContent = '';
    try {
      const definition = readDraft();
      validate(definition);
      const id = editing?.id ?? prefix + crypto.getRandomValues(new Uint32Array(4)).join('-');
      if (editing) checkRevision(id, editing.definition);
      loadLibrary();
      const taken = [...saved].some(([key, item]) => key !== id && item.name === definition.name);
      if (taken || Object.values(strategyPresets).some(preset => preset.label === definition.name)) {
        throw new Error('策略名称已存在，请换个名称。');
      }
      localStorage.setItem(id, JSON.stringify(definition));
      saved.set(id, definition);
      populateSelector();
      dirty = false;
      editing = { id, definition };
      showEditMode();
      scope = 'all';
      if (event.submitter?.value === 'center') {
        if (selector.value === id) {
          updateStrategy();
          runBacktest();
        }
        location.hash = 'center';
      } else {
        openBacktest(id);
      }
    } catch (error) {
      errorNode.textContent = error instanceof DOMException
        ? '保存失败，请检查浏览器的本地存储权限和剩余空间。' : error.message;
    }
  }

  function openBacktest(id) {
    if (selector.value !== id || saved.has(id)) {
      selector.value = id;
      updateStrategy();
    }
    location.hash = 'backtest';
    runBacktest();
  }

  function marketSummary() {
    const settings = marketSettings();
    const contract = settings.market === 'perpetual'
      ? ` · ${directionLabels[settings.direction]} · ${settings.leverage}×` : '';
    return `${dataset.name} · 日线${contract} · ${settings.start} 至 ${settings.end}`;
  }

  function showStats(node, metrics) {
    node.replaceChildren();
    const fields = [
      ['最大回撤', percent(metrics.maxDrawdown)],
      ['夏普比率', metrics.sharpe?.toFixed(2) ?? '—'],
      ['成交笔数', integer.format(metrics.orders)]
    ];
    for (const [label, value] of fields) {
      const item = element('div');
      item.append(element('span', '', label), element('strong', '', value));
      node.append(item);
    }
  }

  function plotEquity(canvas, curve, benchmark) {
    // 固定高分辨率画布随卡片缩放，两条曲线共用同一纵轴。
    canvas.width = 900;
    canvas.height = 210;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const series = benchmark ? ['benchmark', 'equity'] : ['equity'];
    let min = Infinity, max = -Infinity;
    for (const point of curve) {
      for (const key of series) {
        min = Math.min(min, point[key]);
        max = Math.max(max, point[key]);
      }
    }
    for (const key of series) {
      const line = new Path2D();
      curve.forEach((point, i) => {
        const x = i * canvas.width / (curve.length - 1);
        const y = max === min ? 105 : 199 - 188 * (point[key] - min) / (max - min);
        line.lineTo(x, y);
      });
      ctx.strokeStyle = colors[key];
      ctx.lineWidth = key === 'equity' ? 4 : 2;
      ctx.stroke(line);
      if (key === 'equity') {
        const fill = ctx.createLinearGradient(0, 0, 0, canvas.height);
        fill.addColorStop(0, '#c8f47233');
        fill.addColorStop(1, '#c8f47200');
        line.lineTo(canvas.width, canvas.height);
        line.lineTo(0, canvas.height);
        ctx.fillStyle = fill;
        ctx.fill(line);
      }
    }
  }

  function builtInPeriods(id) {
    const preset = strategyPresets[id];
    if (!preset.fast) return {};
    if (selector.value === id) {
      return { fast: byId('fast').valueAsNumber, slow: byId('slow').valueAsNumber };
    }
    return { fast: preset.fast[1], slow: preset.slow[1] };
  }

  function strategyCard(id) {
    const definition = saved.get(id);
    const preset = strategyPresets[id];
    const params = definition ? {} : builtInPeriods(id);
    const settings = marketSettings();
    const exposure = definition?.exposure ?? builtInExposure();
    const card = element('article', 'panel strategy-card');
    const header = element('div', 'panel-heading');
    header.append(element('h2', '', definition?.name ?? selector.querySelector(`option[value="${id}"]`).textContent),
      element('small', '', definition ? '自定义' : '内置'));
    const description = definition ? describe(definition) : presetDescription(id);
    const periods = preset?.fast ? `${params.fast} / ${params.slow} 日 · ` : '';
    const details = element('p', 'card-description', description);
    const summary = element('p', 'card-params', `${periods}${riskSummary({ ...definition, exposure })}`);
    card.append(header, details, summary);
    try {
      const config = definition ? { strategy: 'custom', definition } : { strategy: id, ...params };
      const report = QuantEngine.run(bars, { ...settings, ...config, exposure });
      const total = element('div', 'card-total');
      const rate = report.metrics.totalReturn;
      total.append(element('span', '', '累计收益'), element('strong', rate < 0 ? 'negative' : 'positive', percent(rate)));
      const chart = element('canvas', 'sparkline');
      chart.setAttribute('aria-label', '回测权益曲线');
      plotEquity(chart, report.curve, false);
      const stats = element('div', 'studio-stats');
      showStats(stats, report.metrics);
      card.append(total, chart, stats);
    } catch (error) {
      card.append(element('p', 'status error', error.message));
    }
    const actions = element('div', 'card-actions');
    if (definition) {
      actions.append(
        action('编辑', 'text-button', () => openDraft(definition, id)),
        action('复制', 'text-button', () => openDraft(copyOf(definition))),
        action('删除', 'text-button remove', () => removeStrategy(id, definition))
      );
    } else if (preset.conditions) {
      actions.append(action('用作模板', 'text-button', () => openDraft({
        name: `${preset.label} · 自定义`, ...preset.conditions(params), exposure, stopLoss: 0, takeProfit: 0
      })));
    }
    actions.append(action('查看回测 →', 'button secondary', () => openBacktest(id)));
    card.append(actions);
    return card;
  }

  function showCatalog() {
    const { capital, fee, slippage } = marketSettings();
    byId('center-market').textContent = marketSummary();
    byId('center-settings').textContent = `本金 ${localNumber.format(capital)} ${dataset.quoteAsset ?? ''} · 手续费 ${fee} bp · 单边滑点 ${slippage} bp`;
    byId('catalog-status').textContent = storageNotice;
    for (const button of document.querySelectorAll('[data-scope]')) {
      button.setAttribute('aria-pressed', String(button.dataset.scope === scope));
    }
    const catalog = byId('catalog');
    catalog.replaceChildren();
    if (scope !== 'builtin') {
      for (const id of saved.keys()) catalog.append(strategyCard(id));
    }
    if (scope !== 'custom') {
      for (const id of Object.keys(strategyPresets)) catalog.append(strategyCard(id));
    }
    if (!catalog.childElementCount) {
      const empty = element('div', 'panel empty-catalog');
      empty.append(element('h2', '', '还没有自定义策略'),
        action('去策略工厂创建 →', 'text-button', () => openDraft()));
      catalog.append(empty);
    }
  }

  function descriptions(definition) {
    if (byId('binance-market').value === 'spot') {
      return [`买入 · ${describeGroup(definition.entry)}`, `卖出 · ${describeGroup(definition.exit)}`];
    }
    const items = [];
    const direction = byId('direction').value;
    if (direction !== 'short') {
      items.push(`开多 · ${describeGroup(definition.entry)}`, `平多 · ${describeGroup(definition.exit)}`);
    }
    if (direction !== 'long' && definition.shortEntry) {
      items.push(`开空 · ${describeGroup(definition.shortEntry)}`, `平空 · ${describeGroup(definition.shortExit)}`);
    }
    return items;
  }

  function describe(definition) {
    return descriptions(definition).join('。') + '。';
  }

  function riskSummary({ exposure, takeProfit, stopLoss }) {
    const label = byId('binance-market').value === 'perpetual' ? '保证金预算' : '仓位';
    const parts = [`${label} ${exposure}%`];
    if (takeProfit) parts.push(`止盈 ${takeProfit}%`);
    if (stopLoss) parts.push(`止损 ${stopLoss}%`);
    return parts.join(' · ');
  }

  function defaultRule(indicator, side) {
    const entry = side === 'entry' || side === 'shortExit';
    const rule = { indicator, operator: entry ? 'gt' : 'lt' };
    for (const [key, field] of Object.entries(indicators[indicator].fields)) {
      rule[key] = field.initial;
    }
    if (indicator === 'rsi') {
      rule.operator = entry ? 'lt' : 'gt';
      rule.value = entry ? 30 : 70;
    }
    if (indicator === 'macd') rule.operator = entry ? 'up' : 'down';
    return rule;
  }

  function ruleSelect(key, label, choices, selected) {
    const select = element('select');
    select.name = key;
    select.setAttribute('aria-label', label);
    for (const [value, choice] of Object.entries(choices)) {
      select.add(new Option(choice.label ?? choice, value));
    }
    select.value = selected;
    return select;
  }

  function ruleRow(side, rule) {
    const row = element('div', 'rule');
    const indicator = ruleSelect('indicator', '技术指标', indicators, rule.indicator);
    const comparison = ruleSelect('operator', '比较方式', operators, rule.operator);
    row.append(indicator);
    for (const [key, field] of Object.entries(indicators[rule.indicator].fields)) {
      const label = element('label', 'number-field', field.label);
      const input = element('input');
      input.type = 'number';
      input.name = key;
      input.required = true;
      input.min = field.min;
      input.max = field.max;
      input.step = field.step ?? 1;
      input.value = rule[key];
      label.append(input);
      if (key === 'value') row.append(comparison);
      row.append(label);
    }
    if (!row.contains(comparison)) row.append(comparison);
    const remove = action('×', 'remove-rule', () => {
      row.remove();
      updateButtons(side);
      draftChanged();
    });
    remove.setAttribute('aria-label', '移除此条件');
    row.append(remove);
    indicator.addEventListener('change', () => {
      const replacement = ruleRow(side, defaultRule(indicator.value, side));
      row.replaceWith(replacement);
      updateButtons(side);
      replacement.querySelector('select').focus();
      draftChanged();
    });
    return row;
  }

  function updateButtons(side) {
    const group = byId(`${side}-rules`);
    const count = group.childElementCount;
    byId(`add-${side}`).disabled = count >= maxRules;
    for (const remove of group.querySelectorAll('.remove-rule')) remove.disabled = count === 1;
  }

  function readGroup(side) {
    const rules = Array.from(byId(`${side}-rules`).children, row => {
      const rule = {};
      for (const input of row.querySelectorAll('input, select')) {
        rule[input.name] = input.type === 'number' ? input.valueAsNumber : input.value;
      }
      return rule;
    });
    return { match: byId(`${side}-match`).value, rules };
  }

  function readDraft() {
    function optionalNumber(id) {
      const input = byId(id);
      return input.value === '' && !input.validity.badInput ? 0 : input.valueAsNumber;
    }
    return {
      name: byId('strategy-name').value.trim(),
      entry: readGroup('entry'), exit: readGroup('exit'),
      ...(byId('enable-short').checked && {
        shortEntry: readGroup('shortEntry'), shortExit: readGroup('shortExit')
      }),
      exposure: byId('rule-exposure').valueAsNumber,
      takeProfit: optionalNumber('take-profit'), stopLoss: optionalNumber('stop-loss')
    };
  }

  function copyOf(definition) {
    return { ...definition, name: definition.name.slice(0, 35) + ' · 副本' };
  }

  function showEditMode() {
    builder.querySelector('[value=backtest]').textContent = editing ? '更新并回测 →' : '保存并回测 →';
    builder.querySelector('[value=center]').textContent = editing ? '保存修改' : '保存到策略中心';
  }

  function resetDraft(definition, id) {
    editing = id ? { id, definition } : undefined;
    showEditMode();
    dirty = false;
    byId('enable-short').checked = !!definition?.shortEntry;
    byId('strategy-name').value = definition?.name ?? 'RSI 超跌反弹';
    byId('rule-exposure').value = definition?.exposure ?? 100;
    byId('take-profit').value = definition?.takeProfit || '';
    byId('stop-loss').value = definition?.stopLoss || '';
    for (const side of sides) {
      const group = definition?.[side] ?? { match: 'all', rules: [defaultRule('rsi', side)] };
      byId(`${side}-match`).value = group.match;
      byId(`${side}-rules`).replaceChildren(...group.rules.map(rule => ruleRow(side, rule)));
      updateButtons(side);
    }
    byId('save-error').textContent = '';
  }

  function openDraft(definition, id) {
    if (dirty && !confirm('放弃当前未保存的修改吗？')) return;
    resetDraft(definition, id);
    location.hash = 'factory';
    preview();
    byId('strategy-name').focus();
  }

  function draftChanged() {
    dirty = true;
    byId('save-error').textContent = '';
    clearTimeout(previewTimer);
    previewTimer = setTimeout(preview, 140);
  }

  function preview() {
    if (byId('factory').hidden) return;
    showDirectionFields();
    byId('preview-market').textContent = marketSummary();
    const summary = byId('rule-summary');
    summary.replaceChildren();
    try {
      const definition = readDraft();
      validate(definition);
      summary.append(
        ...descriptions(definition).map(text => element('p', '', text)),
        element('p', '', riskSummary(definition))
      );
      const config = { ...marketSettings(), strategy: 'custom', definition };
      const { metrics, baseline, curve } = QuantEngine.run(bars, config);
      setMetric('preview-return', metrics.totalReturn, percent, true);
      plotEquity(byId('preview-chart'), curve, true);
      const reference = dataset.market === 'perpetual' ? '1 倍做多' : '买入持有';
      byId('preview-benchmark').textContent = `${reference} ${percent(baseline.totalReturn)}`;
      showStats(byId('preview-stats'), metrics);
      byId('preview-result').hidden = false;
      byId('preview-error').textContent = '';
    } catch (error) {
      byId('preview-result').hidden = true;
      byId('preview-error').textContent = error.message;
    }
  }

  function refresh() {
    if (!byId('center').hidden) showCatalog();
    if (!byId('factory').hidden) preview();
  }

  function navigate() {
    const page = ['#center', '#factory'].includes(location.hash) ? location.hash.slice(1) : 'backtest';
    for (const link of document.querySelectorAll('.topbar nav a[href^="#"]')) {
      const id = link.hash.slice(1);
      byId(id).hidden = id !== page;
      if (id === page) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    refresh();
    window.scrollTo(0, 0);
  }

  function showDirectionFields() {
    const perpetual = dataset.market === 'perpetual';
    const direction = perpetual ? byId('direction').value : 'long';
    const toggle = byId('enable-short');
    if (direction === 'short') toggle.checked = true;
    byId('short-settings').hidden = direction !== 'both';
    byId('budget-label').textContent = perpetual ? '保证金预算（%）' : '入场仓位（%）';
    for (const side of sides) {
      const isShort = side.startsWith('short');
      const panel = byId(`${side}-rules`).closest('section');
      panel.hidden = isShort ? direction === 'long' || !toggle.checked : direction === 'short';
      const spot = { entry: '买入', exit: '卖出' };
      const contract = { entry: '开多', exit: '平多', shortEntry: '开空', shortExit: '平空' };
      const title = (perpetual ? contract : spot)[side] ?? contract[side];
      byId(`${side}-title`).textContent = title + '条件';
      byId(`${side}-match`).setAttribute('aria-label', title + '条件逻辑');
      byId(`add-${side}`).textContent = `＋ 添加${title}条件`;
    }
  }

  function start() {
    for (const [side, source] of [['shortEntry', 'entry'], ['shortExit', 'exit']]) {
      const original = byId(`${source}-rules`).closest('section');
      const panel = original.cloneNode(true);
      panel.setAttribute('aria-labelledby', `${side}-title`);
      for (const field of panel.querySelectorAll('[id]')) field.id = field.id.replace(source, side);
      builder.querySelector('.risk-panel').before(panel);
    }
    byId('enable-short').addEventListener('change', showDirectionFields);
    for (const button of document.querySelectorAll('[data-scope]')) {
      button.addEventListener('click', () => {
        scope = button.dataset.scope;
        showCatalog();
      });
    }
    for (const side of sides) {
      byId(`add-${side}`).addEventListener('click', () => {
        const row = ruleRow(side, defaultRule('macd', side));
        byId(`${side}-rules`).append(row);
        updateButtons(side);
        row.querySelector('select').focus();
        draftChanged();
      });
    }
    byId('new-strategy').addEventListener('click', () => openDraft());
    byId('reset-draft').addEventListener('click', () => openDraft());
    byId('edit-current').addEventListener('click', () => openDraft(saved.get(selector.value), selector.value));
    builder.addEventListener('input', draftChanged);
    builder.addEventListener('submit', save);
    window.addEventListener('hashchange', navigate);
    window.addEventListener('storage', event => {
      if (!event.key || event.key.startsWith(prefix)) refreshLibrary();
    });
    resetDraft();
    navigate();
  }

  loadLibrary();
  populateSelector();
  return { start, refresh, describe, riskSummary, get: id => saved.get(id) };
}
