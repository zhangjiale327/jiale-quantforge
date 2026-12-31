'use strict';

const price = n => Number(n.toPrecision(10)).toLocaleString('en-US', { useGrouping: false, maximumSignificantDigits: 10 });
const pct = value => (value > 0 ? '+' : '') + (value * 100).toFixed(2) + '%';
const amount = value => (value > 0 ? '+' : '') + value.toFixed(2) + ' USDT';

function impact(data, report, snapshot, question = '') {
  const { entry, side, leverage } = data;
  const { mark, high, low, change } = report;
  if (!Number.isFinite(mark)) return '';
  const sign = side === 'long' ? 1 : -1;
  const lines = [];
  const delta = sign * (mark - entry);
  const toEntry = entry / mark - 1;
  const basis = change > 0 ? '浮盈' : change < 0 ? '浮亏' : '接近开仓价';
  // Estimate base units only from consistent, unrounded-enough PnL and mark. Never multiply PnL by leverage.
  const gap = snapshot && sign * (snapshot.mark - entry);
  const units = snapshot && Math.abs(gap) / entry >= 0.001 && Math.abs(snapshot.pnl) >= 1 && snapshot.pnl / gap > 0
    ? snapshot.pnl / gap : null;
  const mode = snapshot?.mode === 'cross' ? '全仓' : snapshot?.mode === 'isolated' ? '逐仓' : '';
  lines.push('📍 ' + mode + (leverage ? leverage + '× ' : '') + (sign > 0 ? '多单' : '空单') +
    '，开仓 ' + price(entry) + ' → 最新标记价 ' + price(mark) + '。按方向价差 ' + pct(change) + '，' + basis + '。');
  if (Number.isFinite(snapshot?.pnl)) {
    lines.push('截图时标记 ' + price(snapshot.mark) + '，未实现盈亏 ' + amount(snapshot.pnl) +
      (units ? '。假设仓量未变，当前约 ' + amount(delta * units) + '。' : '。'));
  }
  if (delta !== 0) {
    lines.push((toEntry > 0 ? '再涨 ' : '再跌 ') + pct(Math.abs(toEntry)).slice(1) + ' 到 ' + price(entry) +
      (delta > 0 ? '，这笔浮盈将回吐完。' : '，才回到开仓价。'));
  }
  if (units) {
    lines.push('按估算仓量，标记价每' + (sign > 0 ? '跌' : '涨') + ' 1%，这笔仓位约少 ' +
      (units * mark * 0.01).toFixed(2) + ' USDT。');
  }
  const target = /(?:反弹到|回到|涨到|跌到|到达|如果到|到了|到)\s*(\d+(?:\.\d+)?)(?![\d.%％])/.exec(question);
  const level = target && Number(target[1]);
  if (level > 0 && level <= 1e12) {
    const pnl = sign * (level - entry);
    if (data.liquidation && sign * (level - data.liquidation) <= 0) {
      lines.push('⚠️ ' + price(level) + ' 已越过所填强平价，不能假设原仓位还能持有到这里。');
    } else {
      lines.push('若到 ' + price(level) + '，方向价差 ' + pct(pnl / entry) +
        (units ? '，按原仓量估算盈亏 ' + amount(pnl * units) : '') + '。');
    }
  }
  const defense = sign > 0 ? low : high;
  if (delta > 0 && report.status !== '优先降低强平风险' && sign * (defense - entry) <= 0) {
    lines.push('⚠️ 短线防守位 ' + price(defense) + ' 已在开仓价之外。若目的是保住浮盈，等到那里再处理可能已经转亏。');
  }
  if (delta > 0 && report.status !== '优先降低强平风险') {
    const halfway = (entry + mark) / 2;
    lines.push('若只愿回吐当前浮盈的一半，参考价约 ' + price(halfway) +
      '。到这里应重新评估减仓，机器人没有挂单。');
  }
  if (snapshot?.takeProfit) {
    const move = snapshot.takeProfit / mark - 1;
    lines.push('图中止盈 ' + price(snapshot.takeProfit) + (sign * move > 0 ? '，还需' + (move > 0 ? '上涨 ' : '下跌 ') +
      pct(Math.abs(move)).slice(1) + '。' : '，标记价已触及或越过，请先核对是否成交。'));
  }
  if (snapshot?.stopLoss) lines.push('图中止损 ' + price(snapshot.stopLoss) + '，请核对交易所委托。');
  else if (snapshot) lines.push('图中未能确认有效止损。' + (mode === '全仓' ? '全仓强平价会随账户权益变化。' : '请检查交易所委托。'));
  return lines.join('\n');
}

// Parse only explicit field changes. A hypothetical price must never edit the entry.
function correction(text, current) {
  if (/[?？]|如果|假如|要是|反弹|跌到|涨到|怎么办|建议|是否/.test(text)) return;
  if (/\d,\d/.test(text)) return;
  const clean = text.trim().replace(/[，,。！!]/g, ' ').trim();
  const changes = {};
  if (/模拟盘|策略|下单|暂停|恢复/.test(clean)) return;
  const direction = /^(?:我(?:的|是)?|这笔是|方向是?|改成|改为|其实是|做)?\s*(多|空)(?:仓|单|头)?(?=\s|$)/.exec(clean);
  if (direction) changes.side = direction[1] === '多' ? 'long' : 'short';
  const match = clean.match(/^(?:合约|币种)(?:是|改成|改为)?\s*([a-z0-9]{1,28})$/i);
  if (match) changes.symbol = match[1].toUpperCase();
  for (const [key, pattern] of [
    ['entry', /(?:开仓均?价?|入场价|成本价?|均价)(?:是|改为|改成)?\s*[:：]?\s*(\d+(?:\.\d+)?)/],
    ['liquidation', /(?:强平价?|爆仓价)(?:是|改为|改成)?\s*[:：]?\s*(\d+(?:\.\d+)?)/],
    ['leverage', /(?:杠杆(?:是|改为|改成)?\s*)?(\d{1,3})\s*[倍x×]/i]
  ]) {
    const value = clean.match(pattern);
    if (value) changes[key] = Number(value[1]);
  }
  if (!current.entry && /^\d+(?:\.\d+)?$/.test(clean)) changes.entry = Number(clean);
  if (direction && /^\d+(?:\.\d+)?$/.test(clean.slice(direction[0].length).trim())) {
    changes.entry = Number(clean.slice(direction[0].length).trim());
  }
  return Object.keys(changes).length ? changes : null;
}

const followUp = text => !/模拟盘|回测|策略|绑定|暂停|恢复|确认\s*\d|多空比|清算地图|挂单/.test(text) &&
  /这(?:笔|单|个仓)|现在该|怎么做|还能扛|要平吗|先平|要不要平|要不要走|持仓风险|能不能拿|拿着|再看看|复盘一下|价格到|到\s*\d+\.\d+|我(?:的)?(?:持仓|仓位|空单|多单)|现在呢|然后呢|接下来|为什么|怎么办|怎么操作|怎么处理|还能拿|继续拿|持有|保本|止盈|止损|减仓|反弹|回调|回撤|回吐|跌到|涨到|赚多少|亏多少|浮盈|浮亏|再分析|再看|更新一下|重新分析|强平/.test(text);

module.exports = { impact, correction, followUp };
