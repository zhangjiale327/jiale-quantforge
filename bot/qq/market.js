'use strict';

const intel = require('../../market-data');
const { create, ttl } = require('../../market-cache');
const { loadInputs, calculateEntry, entryText } = require('../entry');
const stamp = value => new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const amount = n => n.toLocaleString('en-US', { maximumSignificantDigits: 6 });
const pct = n => n == null ? '暂无' : n.toFixed(2) + '%';

function exchangeText(data, mode) {
  const lines = [data.pair + ' · 币安永续'];
  const { price, interest, oi, book, flow } = data;
  if (mode !== '挂单') {
    for (const [key, name] of [['global', '全体账户'], ['accounts', '大户账户'], ['positions', '大户持仓']]) {
      const point = data[key]?.at(-1);
      lines.push(name + (point ? ' 多 ' + pct(point.long * 100) + ' / 空 ' + pct(point.short * 100) : ' 暂无数据'));
    }
    if (interest) lines.push('未平仓量 ' + amount(interest.qty) + ' · 1h ' + pct(intel.oiChange(oi, 1)));
    if (price) lines.push('标记价 ' + price.mark + ' USDT · 资金费率 ' + (price.funding * 100).toFixed(4) + '%');
    const share = intel.imbalance(flow);
    if (share != null) lines.push('5 分钟主动买入 ' + pct(100 * share));
    lines.push(...intel.alerts(data));
  }
  if (mode !== '多空比') {
    if (!book) lines.push('订单簿暂不可用');
    else {
      lines.push('各侧近 100 档最大挂单（价格 × 数量）');
      for (const [side, levels] of [['买', book.bids], ['卖', book.asks]]) {
        const top = [...levels].sort((a, b) => b.qty - a.qty).slice(0, 3);
        lines.push(side + ' ' + top.map(p => p.price + ' × ' + p.qty).join('、'));
      }
    }
  }
  const times = mode === '挂单' ? [book?.time] :
    [price?.time, interest?.time, ...['global', 'accounts', 'positions', 'flow', 'oi'].map(k => data[k]?.at(-1)?.time)];
  const available = times.filter(Boolean);
  lines.push(available.length ? '北京时间 ' + stamp(Math.min(...available)) + ' 起' : '请核对合约代码或稍后重试。');
  return lines.join('\n');
}

function walletText(snapshot, pair, mode, previous) {
  const positions = intel.select(snapshot, pair);
  const lines = [pair.slice(0, -4) + ' · Hyperliquid 样本 ' + snapshot.wallets.length + '/' + snapshot.total + ' 个钱包'];
  if (!snapshot.wallets.length) return lines[0] + '\n钱包查询失败，请稍后再试。';
  lines.push('北京时间 ' + stamp(snapshot.time) + ' · 仅代表样本');
  const changes = intel.changes(previous, snapshot, pair);
  if (mode === '巨鲸') {
    for (const p of positions.slice(0, 5)) {
      lines.push(p.wallet.slice(0, 8) + '… ' + (p.size > 0 ? '多 ' : '空 ') + amount(Math.abs(p.size)) +
        ' · 开仓 ' + p.entry + ' · 清算 ' + (p.liquidation ?? '未知'));
    }
    if (previous) lines.push('较上次采样有 ' + changes.length + ' 个钱包变仓');
  } else if (positions.length) {
    const ref = positions[0];
    const field = mode === '持仓分布' ? 'entry' : 'liquidation';
    const rows = intel.buckets(positions, field, intel.priceStep(ref.value / Math.abs(ref.size) || ref.entry));
    rows.sort((a, b) => b.long + b.short - a.long - a.short);
    lines.push((field === 'entry' ? '按开仓价' : '按清算价') + ' · 前 5 档仓位价值 USD');
    for (const row of rows.slice(0, 5)) {
      lines.push(row.low + '–' + row.high + ' 多 ' + amount(row.long) + ' / 空 ' + amount(row.short));
    }
    if (field === 'liquidation') lines.push('缺失清算价 ' + positions.filter(p => !p.liquidation).length + ' 个已排除，金额为仓位名义价值。');
  }
  if (!positions.length) lines.push('样本未发现同名币种的持仓。');
  return lines.join('\n');
}

function createQuery(api = intel, now = Date.now, inputs = loadInputs) {
  // MarketIntel handles its own TTL per endpoint. Only wrap alternate providers.
  const cache = api === intel ? null : create({ now });
  let snapshot, previous;
  return async function query(input, mode, { structured = false } = {}) {
    const pair = intel.symbol(input);
    if (['多空比', '挂单', '市场分析'].includes(mode)) {
      const analysis = mode === '市场分析';
      const [data, hourly] = await Promise.all([
        cache ? cache.get(pair, ttl.quote, () => api.binance(pair), {
          cacheable: data => !Object.keys(data.errors || {}).length
        }) : api.binance(pair),
        analysis ? inputs(pair, now()).catch(() => null) : null
      ]);
      const facts = exchangeText(data, mode);
      if (!analysis) return facts;
      const setup = calculateEntry(data, hourly, now());
      return structured ? { facts, setup } : entryText(setup) + '\n' + facts;
    }
    const latest = cache ? await cache.get('wallets', ttl.wallets, () => api.sample(), {
      cacheable: result => result.wallets.length > 0 && !result.limited
    }) : await api.sample();
    if (latest.wallets.length && (!snapshot || (latest.sampledAt ?? latest.time) !== (snapshot.sampledAt ?? snapshot.time))) {
      previous = snapshot;
      snapshot = latest;
    }
    return walletText(latest, pair, mode, previous);
  };
}

function createLocalQuery() {
  const direct = createQuery();
  return (input, mode) => intel.viaLocal({ type: 'query', pair: intel.symbol(input), mode },
    () => direct(input, mode, { structured: true }));
}

module.exports = { createQuery, createLocalQuery };
