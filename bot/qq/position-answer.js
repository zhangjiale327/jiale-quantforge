'use strict';

const { estimateUnits, price, pct, amount } = require('./position-impact');

const stamp = time => new Date(time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
const points = n => (Math.abs(n) * 100).toFixed(2) + ' 个百分点';
const percent = n => (Math.abs(n) * 100).toFixed(2) + '%';
const urgent = result => result.status === '优先降低强平风险';

function exitChoice(result) {
  switch (result.status) {
    case '优先降低强平风险': return '先处理强平风险，别等目标价。';
    case '优先评估退出': return '优先评估平仓。短线防守位已失守，继续持有的依据减弱。';
    case '考虑减仓': return result.change > 0
      ? '倾向先兑现一部分。若更在意保住浮盈，也可考虑全平，代价是错过后续行情。'
      : '倾向先降低仓位。如果已到可承受的亏损上限，优先评估全平。';
    case '可继续观察持有': return '趋势仍支持持有，暂时没有必须全平的技术信号。';
    default: return '目前缺少继续加仓的依据。全平能消除后续波动，减仓能保留部分机会。';
  }
}

function context(result) {
  const [quick, hour, slow] = result.trends || [];
  return quick ? '5 分钟' + quick + '，1 小时' + hour + '，4 小时' + slow + '。' : '';
}

function levelAnswer(data, r, question, units) {
  const { level, intent, full } = question;
  const long = data.side === 'long', sign = long ? 1 : -1;
  const { entry, liquidation } = data;
  const { mark, high, low, close } = r;
  const tp = intent === 'profit', sl = intent === 'stop';
  const move = level / mark - 1;
  const delta = sign * (level - entry);
  const gain = delta / entry;
  const extra = sign * (level - mark) / entry;
  const towardProfit = sign * move > 0;
  const label = price(level) + (full ? ' 全平' : '');
  if (liquidation && sign * (level - liquidation) <= 0) {
    return ['⚠️ ' + label + ' 已触及或越过所填强平价 ' + price(liquidation) + '，不能假设原仓位还能持有到这里。请先核对交易所风险。'];
  }
  if (tp && delta <= 0) return [label + ' 无法盈利。' + (long ? '多单止盈需高于' : '空单止盈需低于') + '开仓价 ' + price(entry) + '，还要覆盖费用。'];
  if ((tp && !towardProfit) || (sl && sign * move >= 0)) {
    return ['按标记价 ' + price(mark) + '，' + label + ' 的' + (tp ? '止盈' : '止损') +
      '触发条件已满足或方向不对。请核对触发类型、委托和成交记录，不能当作尚未到达的目标。'];
  }
  const lines = [];
  if (tp || (full && towardProfit && delta > 0)) {
    const barrier = long ? high : low;
    const boundary = (long ? '阻力 ' : '支撑 ') + price(barrier);
    const beyond = sign * (level - barrier) > 0;
    const blocked = beyond && sign * (mark - barrier) <= 0;
    const cleared = sign * (close - barrier) > 0;
    const breakout = long ? '突破' : '跌破';
    const opposed = ['考虑减仓', '优先评估退出'].includes(r.status);
    if (urgent(r) || r.status === '优先评估退出') lines.push(exitChoice(r));
    else if (blocked || opposed) lines.push(full
      ? '等到 ' + label + '，目标偏进取。这个价可以作为分批止盈的参考，不建议把整笔仓位都留到这里。'
      : price(level) + ' 符合止盈方向，目标偏进取，可以作为分批退出的参考。');
    else lines.push('可以考虑在 ' + label + (full ? '，全部成交后就不再参与后续行情。' : ' 止盈，能否成交仍取决于后续走势。'));
    if (blocked) lines.push('要先' + breakout + '前 12 根 5 分钟 K 线的' + boundary + '。目标比这里' +
      (long ? '高 ' : '低 ') + percent(level / barrier - 1) + '，' +
      (cleared ? '上一根虽已破位，标记价已回到原来一侧。' : '最新收盘还没确认破位。'));
    else if (beyond) lines.push('标记价已' + breakout + boundary + (cleared ? '，5 分钟收盘也已确认。' : '，5 分钟收盘尚未确认。'));
    else lines.push('从标记价到目标不需要越过前 12 根 5 分钟 K 线的' + boundary + '。');
    if (question.explain && r.change > 0) {
      lines.push('到目标还能增加 ' + points(extra) + '。若反向回到 ' + price((entry + mark) / 2) +
        '，则会回吐 ' + points(r.change / 2) + '，相当于当前浮盈的一半。');
    } else if ((blocked || opposed) && !urgent(r) && r.status !== '优先评估退出') {
      lines.push((r.change > 0 ? '若想保住浮盈，可先兑现一部分。' : '若要控制回撤，可先降低仓位。') +
        (blocked ? '若价格在' + boundary + ' 附近反转，重新评估剩余仓位。' : r.advice));
    }
  } else if (sl) {
    const defense = long ? low : high;
    lines.push(label + (delta > 0 ? ' 属于保护浮盈的止损。' : delta === 0 ? ' 刚好在开仓价，扣费后仍可能亏损。' : ' 是亏损退出情景。') +
      (sign * (level - defense) < 0 ? '等到这里会先越过' : '触发价不远于') + '短线防守位 ' + price(defense) + '。');
  } else {
    lines.push('若到 ' + label + '，' + (extra > 0 ? '对这笔仓位更有利。' : extra < 0 ? '对这笔仓位不利。' : '与标记价相同。'));
  }
  const comparison = extra ? '，比现在' + (extra > 0 ? '多 ' : '少 ') + points(extra) : '';
  lines.push('📐 标记价 ' + price(mark) + (move ? ' 还需' + (move > 0 ? '上涨 ' : '下跌 ') + percent(move) : '') +
    '。若按 ' + price(level) + ' 成交，方向价差 ' + pct(gain) + comparison +
    (units ? '，按原仓量估算盈亏 ' + amount(delta * units) : '') + '。');
  return lines;
}

function answer(data, r, snapshot, q, last) {
  const long = data.side === 'long', sign = long ? 1 : -1;
  const units = estimateUnits(data, snapshot);
  const { mark, change, status, advice, distance } = r;
  const current = '标记价 ' + price(mark) + '，开仓 ' + price(data.entry) + '，方向价差 ' + pct(change) +
    (units ? '，估算盈亏 ' + amount(sign * (mark - data.entry) * units) : '') + '。';
  const heading = data.symbol + ' ' + (long ? '多单' : '空单') + (data.leverage ? ' ' + data.leverage + '×' : '');
  const lines = ['📌 ' + heading];
  const defense = long ? r.low : r.high;
  const danger = urgent(r);
  if (danger) lines.push('⚠️ ' + advice);
  if (q.level && last?.question?.level && last.question.intent === q.intent && q.level !== last.question.level) {
    const old = last.question.level;
    const diff = sign * (q.level - old) / data.entry;
    const reachable = !data.liquidation || sign * (q.level - data.liquidation) > 0;
    if (reachable && (!data.liquidation || sign * (old - data.liquidation) > 0)) {
      lines.push('与上次的 ' + price(old) + ' 相比，按 ' + price(q.level) + ' 成交的方向价差' +
        (diff > 0 ? '多 ' : '少 ') + points(diff) + '。');
    }
  }
  if (q.refresh && Number.isFinite(last?.mark)) {
    const diff = Math.abs(last.mark - q.level) - Math.abs(mark - q.level);
    lines.push('上次标记价 ' + price(last.mark) + ' → ' + price(mark) +
      (diff === 0 ? '，距目标的差额不变。' : '，距 ' + price(q.level) + (diff > 0 ? ' 更近了。' : ' 更远了。')));
  }
  if (q.level) {
    const levels = levelAnswer(data, r, q, units);
    if (q.refresh) {
      lines.push(levels.at(-1));
      if (!danger && levels.length > 1) lines.push(status === last.status ? '判断未变，仍为「' + status + '」。' :
        '判断从「' + last.status + '」变为「' + status + '」。' + advice);
    } else {
      lines.push(...levels);
      if (levels.length > 1 && (q.explain || q.intent === 'profit' || q.full)) lines.push(context(r));
    }
  } else if (q.intent === 'exit') {
    if (!danger && q.explain) {
      lines.push('判断依据是已收盘 K 线与各自 MA20 的关系。' + context(r), advice);
      if (change > 0) lines.push('若回到 ' + price((mark + data.entry) / 2) + '，当前浮盈将回吐一半。');
    } else if (!danger) lines.push(exitChoice(r), current, context(r) + advice);
  } else if (q.intent === 'update') {
    if (Number.isFinite(last?.mark)) {
      const diff = change - last.change;
      lines.push('上次标记价 ' + price(last.mark) + ' → ' + price(mark) +
        (diff ? '，方向价差' + (diff > 0 ? '改善 ' : '减少 ') + points(diff) : '，方向价差不变') + '。');
      lines.push(status === last.status ? '判断未变，仍为「' + status + '」。' : '判断从「' + last.status + '」变为「' + status + '」。');
    } else lines.push(current);
    if (!danger) lines.push(advice);
  } else if (q.intent === 'pnl') {
    lines.push(current);
    if (!units) lines.push('没有可靠仓量，无法换算成 USDT 金额。');
    else lines.push('标记价每' + (long ? '下跌' : '上涨') + ' 1%，估算盈亏减少 ' + (units * mark * 0.01).toFixed(2) + ' USDT。');
  } else if (q.intent === 'profit') {
    const edge = long ? r.high : r.low;
    lines.push('先看 5 分钟' + (long ? '阻力 ' : '支撑 ') + price(edge) +
      (sign * (edge - mark) <= 0 ? '，标记价已到达或越过这里。' : sign * (edge - data.entry) <= 0 ?
        '，到这里仍未盈利。' : '，若在这里成交，方向价差为 ' + pct(sign * (edge / data.entry - 1)) + '。'));
    if (!danger) lines.push(exitChoice(r), context(r) + advice);
  } else {
    lines.push(current, distance == null ? '强平价未知，请先核对交易所保证金。' :
      '距所填强平价 ' + price(data.liquidation) + ' 还有 ' + percent(distance) + '。');
    if (!danger) {
      lines.push('短线防守位 ' + price(defense) + (sign * (mark - defense) <= 0 ? ' 已触及或越过。' : '。') +
        (change > 0 && sign * (defense - data.entry) <= 0 ? '等到这里可能回吐全部浮盈。' : ''));
      if (change > 0) lines.push('若最多接受回吐一半浮盈，对应标记价约 ' + price((mark + data.entry) / 2) + '。');
    }
  }
  if (!q.refresh && Number.isFinite(r.funding) && r.funding * sign > 0 && (q.intent === 'exit' || q.intent === 'profit' || q.full)) {
    lines.push('资金费率 ' + (r.funding * 100).toFixed(4) + '%。若结算时仍为' + (long ? '正，多头' : '负，空头') + '需支付资金费。');
  }
  if (r.time && r.expiresAt) lines.push('\n🕒 北京时间 ' + stamp(r.time) + ' · ' + stamp(r.expiresAt) + ' 到期');
  lines.push('按原仓位未变估算，价差未乘杠杆，未计手续费和资金费。未连接账户，未下单。');
  return lines.filter(Boolean).join('\n');
}

module.exports = { answer };
