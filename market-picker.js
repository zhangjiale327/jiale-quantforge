'use strict';

const MarketPicker = (() => {
  const pageSize = 40;
  const cacheTime = 5 * 60 * 1000;
  const cache = new Map();

  function matchingMarkets(markets, keyword) {
    const query = keyword.toUpperCase().replace(/[\s/\-]/g, '');
    if (!query) return markets;
    const exact = [], prefix = [], other = [];
    for (const item of markets) {
      if (item.symbol === query || item.base === query) exact.push(item);
      else if (item.symbol.startsWith(query) || item.base.startsWith(query)) prefix.push(item);
      else if (item.symbol.includes(query) || item.quote.includes(query)) other.push(item);
    }
    return [...exact, ...prefix, ...other];
  }

  function bind(button, options) {
    const dialog = document.createElement('dialog');
    dialog.className = 'market-picker';
    dialog.setAttribute('aria-label', '币安币种搜索');
    dialog.innerHTML = `
      <div class="market-picker-heading">
        <div><h2>搜索币种</h2><p class="market-picker-market"></p></div>
        <button type="button" class="button secondary market-picker-close">完成</button>
      </div>
      <input class="market-picker-query" type="search" placeholder="搜索 BTC、ETH、BTC/USDT 或中文币种" aria-label="搜索交易对" autocomplete="off" spellcheck="false">
      <p class="market-picker-summary" role="status"></p>
      <div class="market-picker-list" aria-label="交易对搜索结果"></div>
      <button type="button" class="button secondary market-picker-more" hidden>加载更多</button>
      <button type="button" class="button secondary market-picker-retry" hidden>重新加载</button>
    `;
    document.body.append(dialog);
    const find = selector => dialog.querySelector(selector);
    const query = find('.market-picker-query');
    const summary = find('.market-picker-summary');
    const list = find('.market-picker-list');
    const more = find('.market-picker-more');
    const retry = find('.market-picker-retry');
    let market;
    let markets = [];
    let request;
    let matches = [];
    let shown = 0;

    function refreshSelection() {
      const selected = options.selected();
      for (const row of list.querySelectorAll('button')) {
        const active = selected.includes(row.dataset.symbol);
        row.setAttribute('aria-pressed', String(active));
        row.lastElementChild.textContent = active ? '已选' : options.limit ? '添加' : '选择';
        row.disabled = Boolean(options.limit && !active && selected.length >= options.limit);
      }
      summary.textContent = `找到 ${matches.length} / ${markets.length} 个交易对` +
        (options.limit ? ` · 已选 ${selected.length} / ${options.limit}` : '');
    }

    function appendResults() {
      const fragment = document.createDocumentFragment();
      for (const item of matches.slice(shown, shown + pageSize)) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'market-picker-row';
        row.dataset.symbol = item.symbol;
        const label = document.createElement('strong');
        label.textContent = `${item.base}/${item.quote}`;
        const code = document.createElement('small');
        code.textContent = item.symbol;
        const action = document.createElement('span');
        row.append(label, code, action);
        row.addEventListener('click', () => {
          if (!options.limit) {
            options.select(item.symbol);
            dialog.close();
            return;
          }
          const selected = options.selected();
          const updated = selected.includes(item.symbol)
            ? selected.filter(symbol => symbol !== item.symbol)
            : [...selected, item.symbol];
          if (updated.length > options.limit) return;
          options.select(updated);
          refreshSelection();
        });
        fragment.append(row);
      }
      list.append(fragment);
      shown = list.children.length;
      more.hidden = shown >= matches.length;
      refreshSelection();
    }

    function search() {
      matches = matchingMarkets(markets, query.value);
      shown = 0;
      list.replaceChildren();
      list.scrollTop = 0;
      appendResults();
    }

    async function load() {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      query.disabled = true;
      retry.hidden = true;
      more.hidden = true;
      list.replaceChildren();
      summary.textContent = '正在获取币安市场目录…';
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const saved = cache.get(market);
        const entries = saved && Date.now() - saved.time < cacheTime
          ? saved.entries : await BinanceMarket.listMarkets(market, controller.signal);
        if (request !== controller || !dialog.open) return;
        cache.set(market, { entries, time: saved?.entries === entries ? saved.time : Date.now() });
        markets = entries;
        query.disabled = false;
        search();
        query.focus();
      } catch (error) {
        if (request !== controller || !dialog.open) return;
        summary.textContent = controller.signal.aborted ? '获取市场目录超时，请重试。' : error.message;
        retry.hidden = false;
      } finally {
        clearTimeout(timer);
        if (request === controller) request = undefined;
      }
    }

    button.addEventListener('click', () => {
      market = options.market();
      find('.market-picker-market').textContent = market === 'perpetual' ? '币安 USDT 本位永续合约' : '币安现货';
      query.value = '';
      dialog.showModal();
      load();
    });
    find('.market-picker-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      request?.abort();
      request = undefined;
    });
    query.addEventListener('input', search);
    more.addEventListener('click', appendResults);
    retry.addEventListener('click', load);
  }

  return { bind };
})();
