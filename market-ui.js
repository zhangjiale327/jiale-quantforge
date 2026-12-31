'use strict';

(() => {
  const api = MarketIntel;
  const el = id => document.getElementById(id);
  const text = (id, value) => { el(id).textContent = value; };
  const fmt = n => n == null ? '—' : n.toLocaleString('en-US', { maximumSignificantDigits: 10 });
  const money = n => n >= 1e8 ? (n / 1e8).toFixed(2) + '亿' : n >= 1e4 ? (n / 1e4).toFixed(1) + '万' : fmt(+n.toFixed(2));
  const pct = value => value == null ? '—' : value.toFixed(2) + '%';
  const stamp = time => time ? new Date(time).toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '—';
  const range = row => fmt(row.low) + ' – ' + fmt(row.high);
  const sum = rows => rows.reduce((total, p) => total + p.value, 0);
  const short = wallet => wallet.slice(0, 6) + '…' + wallet.slice(-4);
  const storageKey = 'quantforge.market.wallets.v1';
  let list = api.defaults;
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved) list = api.addresses(saved);
  } catch { /* Private browsing uses the built-in list. */ }
  let current, controller, snapshot, fetching, lastSample = 0, timer;
  let pair = 'BTCUSDT', view = 'entry', order = 'price';
  const history = [];
  const base = () => pair.slice(0, -4);
  const names = {
    price: '标记价', ticker: '24小时行情', interest: '未平仓量', book: '订单簿', oi: '持仓历史',
    global: '全体账户', accounts: '大户账户', positions: '大户持仓', flow: '主动买卖量'
  };
  function node(tag, parent, content, cls) {
    const item = document.createElement(tag);
    if (cls) item.className = cls;
    if (content != null) item.textContent = content;
    parent.append(item);
    return item;
  }

  function graph(id, lines, label) {
    // All coordinates are numeric and all labels are set as text.
    const box = el(id);
    box.replaceChildren();
    if (!lines.length) return;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 600 120');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
    const points = lines.flatMap(line => line.points);
    const xs = points.map(point => point[0]), ys = points.map(point => point[1]);
    const minX = Math.min(...xs), maxX = Math.max(...xs);
    const minY = lines.length > 1 ? 0 : Math.min(...ys), maxY = Math.max(...ys);
    for (const { points, color } of lines) {
      const xy = points.map(([x, y]) => [
        600 * (x - minX) / (maxX - minX || 1), 113 - 104 * (y - minY) / (maxY - minY || 1)
      ]);
      const line = 'M' + xy.join(' L');
      for (const fill of [true, false]) {
        const path = document.createElementNS(svg.namespaceURI, 'path');
        path.setAttribute('d', fill ? line + ' L' + xy.at(-1)[0] + ',120 L' + xy[0][0] + ',120 Z' : line);
        path.setAttribute('fill', fill ? color : 'none');
        path.setAttribute('opacity', fill ? '.12' : '1');
        path.setAttribute('stroke', fill ? 'none' : color);
        path.setAttribute('stroke-width', '1.8');
        path.setAttribute('vector-effect', 'non-scaling-stroke');
        svg.append(path);
      }
    }
    box.append(svg);
  }

  function renderBook() {
    const book = current?.book;
    const target = el('orders');
    target.replaceChildren();
    el('depth').replaceChildren();
    text('book-caption', book ? '买卖各 ' + book.bids.length + ' 档 · ' + stamp(book.time) : '暂无可用订单簿');
    if (!book) return;
    graph('depth', [book.bids, book.asks].map((levels, i) => ({
      points: levels.map(p => [p.price, p.total]), color: i ? 'var(--sell)' : 'var(--buy)'
    })), '币安买卖挂单累计深度');
    for (const [i, side] of [book.bids, book.asks].entries()) {
      const levels = (order === 'qty' ? [...side].sort((a, b) => b.qty - a.qty) : side).slice(0, 8);
      const table = node('table', target, null, i ? 'sell' : 'buy');
      const head = table.createTHead().insertRow();
      for (const value of [i ? '卖价' : '买价', '数量', '累计数量']) node('th', head, value);
      const body = table.createTBody();
      for (const level of levels) {
        const row = body.insertRow();
        for (const value of [level.price, level.qty, level.total]) row.insertCell().textContent = fmt(value);
        row.style.setProperty('--weight', 100 * level.qty / Math.max(...levels.map(p => p.qty)) + '%');
      }
    }
  }

  function renderMarket() {
    const { price, interest, oi, flow, errors } = current || { errors: {} };
    const issues = Object.keys(errors);
    text('issue', issues.length ? '币安部分数据不可用 · ' + issues.map(k => names[k]).join('、') + '（' + errors[issues[0]] + '）' : '');
    text('label', pair + ' · 标记价格');
    text('interest-label', '未平仓量 · ' + base());
    text('mark', fmt(price?.mark));
    text('quote-time', price ? 'USDT · ' + stamp(price.time) : '—');
    text('interest', fmt(interest?.qty));
    text('interest-delta', '近 1 小时 ' + pct(api.oiChange(oi, 1)) + ' · ' + stamp(interest?.time));
    text('funding', price ? (price.funding * 100).toFixed(4) + '%' : '—');
    const share = api.imbalance(flow);
    text('buy-ratio', share == null ? '—' : pct(share * 100));
    text('volume', flow ? '买 ' + fmt(flow.at(-1).buy) + ' / 卖 ' + fmt(flow.at(-1).sell) + ' · ' + stamp(flow.at(-1).time) : '—');
    const warnings = current ? api.alerts(current) : [];
    el('warning').hidden = !warnings.length;
    text('warning', '异动提醒 · ' + warnings.join(' · '));
    const ratios = el('ratios');
    ratios.replaceChildren();
    text('ratio-time', '最近 5 分钟统计 · 北京时间');
    for (const key of ['global', 'accounts', 'positions']) {
      const row = current?.[key]?.at(-1);
      const title = node('div', ratios, null, 'split');
      node('span', title, names[key]);
      if (!row) { node('small', title, '暂无数据'); continue; }
      node('small', title, stamp(row.time));
      node('strong', title, pct(row.long * 100), 'buy');
      node('strong', title, pct(row.short * 100), 'sell');
      const track = node('div', ratios, null, 'track');
      node('div', track).style.width = (row.long * 100) + '%';
    }
    const change = api.oiChange(oi, 24);
    text('oi-delta', pct(change));
    el('oi-delta').className = change == null ? '' : change >= 0 ? 'buy' : 'sell';
    text('oi-caption', '近 24 小时 · 每 5 分钟 · ' + base());
    graph('oi-chart', oi?.length > 1 ? [{ points: oi.map(p => [p.time, p.qty]), color: 'var(--accent)' }] : [], '未平仓量历史');
    text('oi-note', oi ? '最低 ' + fmt(Math.min(...oi.map(p => p.qty))) + ' · 最高 ' +
      fmt(Math.max(...oi.map(p => p.qty))) + ' · ' + stamp(oi.at(-1).time) : '暂无可用历史');
    renderBook();
  }

  function details(container, positions) {
    const table = node('table', container);
    const header = table.createTHead().insertRow();
    for (const item of ['钱包', '方向', '数量', '价值 USD', '开仓价', '清算价', '杠杆', '浮盈亏 USD']) node('th', header, item);
    const body = table.createTBody();
    for (const p of positions) {
      const row = body.insertRow();
      const address = row.insertCell();
      address.textContent = short(p.wallet);
      address.title = p.wallet;
      const direction = row.insertCell();
      direction.textContent = p.size > 0 ? '多' : '空';
      direction.className = p.size > 0 ? 'buy' : 'sell';
      for (const value of [fmt(Math.abs(p.size)), money(p.value), fmt(p.entry), fmt(p.liquidation), p.leverage + '×', fmt(+p.pnl.toFixed(2))]) {
        row.insertCell().textContent = value;
      }
    }
  }

  function bars(container, rows, sideMax) {
    const header = node('div', container, null, 'band head');
    for (const label of ['多头价值 / 钱包数', '平均开仓价 · USD', '空头价值 / 钱包数']) node('span', header, label);
    for (const row of rows) {
      const band = node('div', container, null, 'band');
      for (const side of ['long', 'short']) {
        if (side === 'short') node('span', band, range(row));
        const item = node('div', band, null, side === 'long' ? 'buy' : 'sell');
        node('i', item).style.width = 100 * row[side] / sideMax + '%';
        node('span', item, row[side + 's'] ? money(row[side]) + ' / ' + row[side + 's'] : '—');
        item.title = fmt(row[side + 'Qty']) + ' ' + base() + ' · ' + fmt(row[side]) + ' USD';
      }
    }
  }

  function heatmap(container, step) {
    const series = history.map(s => ({
      time: s.time, count: s.wallets.length, bins: api.buckets(api.select(s, pair), 'liquidation', step)
    }));
    const all = series.flatMap(item => item.bins);
    if (!all.length) { node('p', container, '样本未提供有效清算价。', 'empty'); return; }
    const prices = [...new Set(all.map(row => row.low))].sort((a, b) => b - a);
    const max = Math.max(1, ...all.map(row => Math.max(row.long, row.short)));
    const grid = node('div', container, null, 'heat');
    grid.style.gridTemplateColumns = 'max-content repeat(' + series.length + ', minmax(105px,1fr))';
    node('small', grid, '清算价 · USD');
    for (const { time, count } of series) node('small', grid, stamp(time) + ' · ' + count + ' 户');
    for (const price of prices) {
      node('span', grid, range(all.find(row => row.low === price)));
      for (const { bins } of series) {
        const row = bins.find(row => row.low === price);
        const cell = node('div', grid);
        if (!row) continue;
        for (const side of ['long', 'short']) {
          if (!row[side + 's']) continue;
          const item = node('span', cell, (side === 'long' ? '多 ' : '空 ') + money(row[side]) + ' / ' + row[side + 's']);
          item.style.background = 'rgba(' + (side === 'long' ? '32,182,134,' : '220,75,101,') +
            (0.1 + 0.7 * Math.sqrt(row[side] / max)) + ')';
          item.title = fmt(row[side + 'Qty']) + ' ' + base() + ' · ' + fmt(row[side]) + ' USD';
        }
      }
    }
    container.scrollLeft = container.scrollWidth;
  }

  function renderWallets() {
    const rows = el('distribution'), totals = el('totals');
    rows.replaceChildren();
    totals.replaceChildren();
    el('step').hidden = view === 'wallet';
    text('asset', base() + ' · Hyperliquid 样本');
    text('sample-note', '仅代表监控钱包，与币安全市场分开统计。');
    if (!snapshot?.wallets.length) {
      text('coverage', snapshot ? '钱包查询失败 · ' + (snapshot.limited ? '请求过频' : '请检查网络') : '正在查询 ' + list.length + ' 个钱包…');
      node('p', rows, snapshot ? '暂无可用快照，请稍后刷新。' : '正在获取公开持仓…', 'empty');
      return;
    }
    const positions = api.select(snapshot, pair);
    text('coverage', '已查 ' + snapshot.wallets.length + '/' + snapshot.total + ' 个钱包 · ' + positions.length +
      ' 个持仓 · ' + stamp(snapshot.time) + (snapshot.limited ? ' · 限流' : ''));
    if (!positions.length) {
      node('p', rows, '查询成功的钱包中未发现 ' + base() + ' 同名持仓。可更换币种或样本。', 'empty');
      return;
    }
    const ref = positions.find(p => p.value > 0);
    const step = api.priceStep(ref ? ref.value / Math.abs(ref.size) : positions[0].entry, +el('step').value);
    const eligible = view === 'liquidation' ? positions.filter(p => p.liquidation) : positions;
    for (const positive of [true, false]) {
      const side = eligible.filter(p => (p.size > 0) === positive);
      node('strong', totals, (positive ? '多头 ' : '空头 ') + money(sum(side)) + ' USD · ' + side.length + ' 户', positive ? 'buy' : 'sell');
    }
    if (view === 'wallet') {
      details(rows, positions);
      const diff = api.changes(history.at(-2), snapshot, pair);
      text('sample-note', history.length < 2 ? '等待下次采样后对比仓位变化。' : diff.length
        ? diff.map(d => short(d.wallet) + ' ' + d.label + ' ' + fmt(d.from) + ' → ' + fmt(d.to)).join(' · ')
        : '两次均查询成功的钱包未发现持仓数量变化。');
    } else if (view === 'liquidation') {
      heatmap(rows, step);
      text('sample-note', '颜色越深，区间内仓位价值越大。显示名义价值（USD）/ 钱包数，并非实际爆仓金额。' +
        '本次缺少清算价 ' + (positions.length - eligible.length) + ' 个，已排除。近 ' + history.length + ' 次采样。');
    } else {
      const bins = api.buckets(positions, view, step);
      bars(rows, bins, Math.max(1, ...bins.map(b => Math.max(b.long, b.short))));
      text('sample-note', '每档 ' + fmt(step) + ' USD · 按开仓均价分组，显示当前名义价值（USD）和钱包数。仅代表样本。');
    }
  }

  async function refresh(input = pair, force = false) {
    try { pair = api.symbol(input); }
    catch (error) { text('issue', error.message); return; }
    if (force) el('symbol').value = pair;
    if (current?.pair !== pair) {
      current = null;
      el('symbol').value = pair;
      renderMarket();
    }
    clearTimeout(timer);
    controller?.abort();
    const request = controller = new AbortController();
    text('refresh', '刷新中');
    renderWallets();
    if (!fetching && (!snapshot || Date.now() - lastSample >= (force ? 10000 : 45000))) {
      const selected = list;
      const direct = () => api.sample(selected, undefined, { force });
      const sampling = selected === api.defaults ? api.viaLocal({ type: 'sample', force }, direct) : direct();
      fetching = sampling.then(result => {
        if (selected !== list) return;
        snapshot = result;
        lastSample = result.sampledAt;
        if (result.time && result.sampledAt !== history.at(-1)?.sampledAt) {
          history.push(result);
          if (history.length > 30) history.shift();
        }
        renderWallets();
      }).finally(() => { if (selected === list) fetching = null; });
    }
    try {
      const selected = pair;
      const market = api.viaLocal({ type: 'binance', pair: selected, force },
        () => api.binance(selected, request.signal, { force }), request.signal);
      await Promise.all([fetching, market.then(data => {
        if (controller !== request) return;
        current = data;
        renderMarket();
      })]);
    } catch (error) {
      if (!request.signal.aborted) text('issue', '本次刷新失败，请稍后重试。');
    } finally {
      if (controller === request) {
        text('refresh', '刷新');
        timer = setTimeout(poll, 60000);
      }
    }
  }
  function poll() {
    if (el('auto').checked && !document.hidden) refresh();
    else timer = setTimeout(poll, 60000);
  }
  el('market-form').onsubmit = event => { event.preventDefault(); refresh(el('symbol').value, true); };
  MarketPicker.bind(el('choose'), { market: () => 'perpetual', selected: () => [pair], select: code => refresh(code) });
  el('step').onchange = renderWallets;
  for (const id of ['tabs', 'book-sort']) {
    el(id).onclick = event => {
      if (event.target.tagName !== 'BUTTON') return;
      for (const b of el(id).children) b.setAttribute('aria-pressed', String(b === event.target));
      if (id === 'tabs') { view = event.target.dataset.view; renderWallets(); }
      else { order = event.target.dataset.mode; renderBook(); }
    };
  }
  el('manage').onclick = () => {
    el('addresses').value = list.join('\n');
    text('wallet-error', '');
    el('wallets').showModal();
  };
  el('reset').onclick = () => { el('addresses').value = api.defaults.join('\n'); };
  el('cancel').onclick = () => el('wallets').close();
  el('wallet-form').onsubmit = event => {
    event.preventDefault();
    try {
      const selected = api.addresses(el('addresses').value);
      localStorage.setItem(storageKey, selected.join('\n'));
      list = selected;
    } catch (error) {
      text('wallet-error', error instanceof DOMException ? '请允许浏览器保存本地数据。' : error.message);
      return;
    }
    snapshot = fetching = null;
    history.length = 0;
    el('wallets').close();
    refresh();
  };
  refresh();
})();
