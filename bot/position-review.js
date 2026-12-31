'use strict';

const { shared, ttl } = require('../market-cache');
const { listMarkets } = require('../binance');
const { candles, summarize } = require('./candle-stats');

const steps = { '5m': 300000, '1h': 3600000, '4h': 14400000 };
const endpoint = 'https://fapi.binance.com/fapi/v1/';
const format = n => Number(n.toPrecision(12)).toLocaleString('en-US', { useGrouping: false, maximumSignificantDigits: 12 });
const pct = n => (n > 0 ? '+' : '') + (n * 100).toFixed(2) + '%';
const timestamp = t => new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });

function position(input) {
  const symbol = typeof input?.symbol === 'string' ? input.symbol.trim().toUpperCase().replace(/[/\-]USDT$/, 'USDT') : '';
  const pair = symbol.endsWith('USDT') ? symbol : symbol + 'USDT';
  if (!/^[\p{L}\p{N}]{1,28}USDT$/u.test(pair)) throw new Error('请核对币安 USDT 永续合约代码。');
  const { side } = input;
  if (side !== 'long' && side !== 'short') throw new Error('请确认持仓方向是多仓还是空仓。');
  function decimal(value, label) {
    if (!['number', 'string'].includes(typeof value) || (typeof value === 'string' && !/^\d+(\.\d+)?$/.test(value)) ||
        !(+value >= 1e-12 && +value <= 1e12)) throw new Error('请核对' + label + '。');
    return +value;
  }
  const entry = decimal(input.entry, '开仓均价');
  const optional = (v, name) => v == null || v === '' ? null : decimal(v, name);
  const liquidation = optional(input.liquidation, '强平价');
  const leverage = optional(input.leverage, '杠杆倍数');
  if (leverage !== null && (!Number.isInteger(leverage) || leverage > 125)) throw new Error('杠杆须为 1 至 125 的整数。');
  return { symbol: pair, side, entry, leverage, liquidation };
}

async function fetchMarket(symbol, time, request = fetch) {
  const signal = AbortSignal.timeout(12000);
  const markets = await listMarkets('perpetual', signal);
  if (!markets.some(item => item.symbol === symbol)) throw new Error('未找到该币安 USDT 永续合约，请核对合约代码。');
  async function read(url, upstream) {
    const response = await request(url, { redirect: 'error', cache: 'no-store', signal: upstream });
    if (!response.ok) throw new Error('币安行情不可用，请稍后重试。');
    return response.json();
  }
  async function frame([interval, step]) {
    const end = Math.floor(time / step) * step;
    const url = new URL('klines', endpoint);
    url.search = new URLSearchParams({ symbol, interval, limit: 30, endTime: end - 1 });
    const bars = await shared.get('position:bars:' + url.href, ttl.history, async upstream => {
      const result = candles(await read(url, upstream), step, end);
      if (!result || result.length !== 30) throw new Error('K 线未收齐');
      return result;
    }, { signal });
    return [interval, bars];
  }
  const url = new URL('premiumIndex', endpoint);
  url.search = new URLSearchParams({ symbol });
  const [premium, frames] = await Promise.all([
    read(url, signal), Promise.all(Object.entries(steps).map(frame))
  ]);
  if (premium.symbol !== symbol) throw new Error('合约报价不匹配。');
  const rate = premium.lastFundingRate;
  return {
    symbol, time: premium.time, mark: Number(premium.markPrice), end: Math.floor(time / steps['5m']) * steps['5m'],
    funding: rate == null || String(rate).trim() === '' ? null : Number(rate), frames: Object.fromEntries(frames)
  };
}

function technical(symbol, market, now) {
  const { mark, frames, time, end } = market;
  const expiresAt = Math.min(time + 90000, end + steps['5m']);
  if (market.symbol !== symbol || !Number.isSafeInteger(time) || time > now + 5000 || now >= expiresAt ||
      !Number.isFinite(mark) || mark <= 0 || end !== Math.floor(now / steps['5m']) * steps['5m']) {
    throw new Error('标记价或 K 线已过期，请重新分析。');
  }
  if (Object.keys(steps).some(key => frames?.[key]?.length !== 30)) throw new Error('K 线不完整，暂缓判断。');
  const [quick, hourly, slow] = Object.keys(steps).map(key => summarize(frames[key]));
  // Exclude the latest close so it can confirm a break.
  const range = frames['5m'].slice(-13, -1);
  const low = Math.min(...range.map(b => b.low)), high = Math.max(...range.map(b => b.high));
  return { quick, hourly, slow, low, high, expiresAt };
}

const trend = frame => ({ '1': '偏多', '0': '走平', '-1': '偏空' })[frame.trend];

async function chartSummary(symbol, { now = Date.now, load = fetchMarket } = {}) {
  const market = await load(symbol, now());
  const { quick, hourly, slow, low, high, expiresAt } = technical(symbol, market, now());
  const close = quick.last.close;
  const location = close > high ? '收盘已突破前高' : close < low ? '收盘已跌破前低' : '收盘仍在区间内';
  return [
    '币安永续标记价 ' + format(market.mark) + ' USDT',
    '收盘对比 MA20 · 5 分钟' + trend(quick) + ' / 1 小时' + trend(hourly) + ' / 4 小时' + trend(slow),
    '前 12 根 5 分钟支撑 / 阻力 ' + format(low) + ' / ' + format(high),
    '最新 5 分钟收盘 ' + format(close) + '，' + location + '。',
    '北京时间 ' + timestamp(market.time) + ' · ' + timestamp(expiresAt) + ' 到期'
  ].join('\n');
}

function analyze(input, market, now) {
  const { symbol, side, entry, leverage, liquidation } = position(input);
  const { mark, time } = market;
  const { quick, hourly, slow, low, high, expiresAt } = technical(symbol, market, now);
  const sign = side === 'long' ? 1 : -1;
  const distance = liquidation == null ? null : sign * (mark - liquidation) / mark;
  if (distance !== null && distance <= 0) throw new Error('当前标记价已触及或越过所填强平价。请先在交易所核对仓位状态、方向和强平价。');
  const change = sign * (mark / entry - 1);
  const defense = sign > 0 ? low : high;
  const breached = sign * (quick.last.close - defense) < 0;
  const crossing = sign * (mark - defense) < 0;
  const aligned = [quick, hourly, slow].every(f => f.trend === sign) && sign * (mark - hourly.average) > 0;
  const adverse = hourly.trend === -sign && quick.trend === -sign;
  const share = quick.buyShare === null ? null : sign > 0 ? quick.buyShare : 1 - quick.buyShare;
  const action = sign > 0 ? '跌破' : '突破';
  const threshold = '5 分钟收盘' + action + ' ' + format(defense);
  let status, advice;
  if (distance !== null && distance <= 0.03) {
    status = '优先降低强平风险';
    advice = '标记价距所填强平价不超过 3%。先核对交易所保证金和可减仓数量，不等 K 线确认。';
  } else if (distance !== null && sign * (defense - liquidation) <= 0) {
    status = '优先降低强平风险';
    advice = '按所填强平价，价格可能先触发强平再到技术防守位。请先核对交易所风险，不能等到该价位再处理。';
  } else if (breached && adverse && crossing) {
    status = '优先评估退出';
    advice = threshold + '，短线和小时趋势均逆向。若仍未收回该价位，优先考虑减仓或退出。';
  } else if (breached && !crossing && hourly.trend !== -sign) {
    status = '暂缓加仓';
    advice = threshold + '，但标记价已回到防守位内。等待下一根收盘确认，若再次失守则评估减仓。';
  } else if (breached || crossing || hourly.trend === -sign) {
    status = '考虑减仓';
    advice = (breached ? threshold + '。' : crossing ? '标记价已越过防守位，仍需收盘确认。' : '小时趋势与仓位相反。') +
      '先控制敞口，若下一根 ' + threshold + '，重新评估退出。';
  } else if (aligned && share !== null && share > 0.5 && distance !== null) {
    status = '可继续观察持有';
    advice = '三个周期与仓位同向，主动成交支持。若' + threshold + '，撤销持有判断并评估减仓。';
  } else {
    status = '暂缓加仓';
    advice = (distance === null ? '未提供强平价，无法判断强平缓冲。' : '趋势和主动成交方向尚未形成一致支持。') +
      '若' + threshold + '，优先评估减仓。';
  }
  const direction = sign > 0 ? '多单' : '空单';
  const title = symbol + ' · ' + direction + (leverage ? ' ' + leverage + '×' : '') + ' · ' + status;
  const detail = [
    advice,
    '',
    '开仓 ' + format(entry) + ' · 标记 ' + format(mark) + ' USDT · 按方向价差 ' + pct(change) + '（未乘杠杆）',
    distance === null ? '强平价未知，需在交易所核对' :
      '所填强平价 ' + format(liquidation) + ' · 距标记价 ' + (100 * distance).toFixed(2) + '%',
    '',
    '5 分钟支撑 / 阻力（前 12 根） ' + format(low) + ' / ' + format(high) + ' · 最新收盘 ' + format(quick.last.close),
    '收盘对比 MA20 · 5 分钟' + trend(quick) + ' / 1 小时' + trend(hourly) + ' / 4 小时' + trend(slow),
    '1 小时 MA20 ' + format(hourly.average) + ' · 5 分钟主动买入 ' +
      (quick.buyShare === null ? '未知' : (quick.buyShare * 100).toFixed(1) + '%') +
      (Number.isFinite(market.funding) ? ' · 资金费率 ' + (market.funding * 100).toFixed(4) + '%' : ''),
    '',
    '北京时间 ' + timestamp(time) + ' · ' + timestamp(expiresAt) + ' 到期',
    '单仓分析未计手续费和资金费。未连接账户，未下单。'
  ].join('\n');
  return { title, detail, status, symbol, time, expiresAt, change, distance, low, high, mark, advice,
    close: quick.last.close, trends: [quick, hourly, slow].map(trend), funding: market.funding };
}

async function review(input, { now = Date.now, load = fetchMarket } = {}) {
  const data = position(input);
  let market;
  try { market = await load(data.symbol, now()); }
  catch { throw new Error('无法取得完整的币安 USDT 永续行情，请核对合约代码或稍后再试。'); }
  return analyze(data, market, now());
}

module.exports = { position, fetchMarket, analyze, review, chartSummary };
