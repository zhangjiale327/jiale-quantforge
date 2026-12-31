'use strict';

// Official QQ replies are plain text. Keep whole sections and never cut a price or emoji in half.
const limit = 1800;
const join = parts => parts.filter(Boolean).join('\n\n');
const stamp = t => new Date(t).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', hour12: false, month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit'
});
const icons = { long: '🟢', short: '🔴', wait: '⏸️' };
const check = value => value ? '✓' : '○';

const help = join([
  '📋 QuantForge · 模拟盘指令\n状态　持仓　收益　行情　策略　风控',
  '📷 仓位分析\n私聊发单仓图，或在绑定群 @我并附图\n可追问「现在呢」「反弹到指定价格呢」。群内需 @我，结果全群可见',
  '📊 市场查询\nBTC 市场分析　BTC 多空比\nBTC 持仓分布　BTC 清算地图\nETH 巨鲸　SOL 挂单',
  '💬 私聊助手\n分析 BTC 的方向和入场区间\n回测 ETH 最近三个月双均线\n我一共赚了多少？\n发送「清空对话」重置上下文',
  '模拟盘控制 · 需二次确认\n暂停模拟盘　恢复模拟盘　取消\n私聊管理群聊 · 绑定群　解绑群'
]);

function formatSetup(setup) {
  const { side, pair, reference: r, expiresAt } = setup;
  const icon = icons[side] || '📍';
  if (!r) return icon + ' ' + setup.title + '\n' + wrap(setup.detail);
  const { levels } = r;
  const start = stamp(r.time), end = stamp(expiresAt);
  const expiry = end.split(' ')[0] === start.split(' ')[0] ? end.split(' ').at(-1) : end;
  return join([
    [icon + ' ' + pair + ' · ' + (side === 'long' ? '做多参考' : '做空参考'),
      r.state + (r.aligned ? '' : ' · 反转待确认'),
      '标记价 ' + r.mark + ' USDT',
      '北京时间 ' + start + ' → ' + expiry + ' 到期'].join('\n'),
    ['🎯 关键价位 · USDT',
      '入场　' + levels.low + '–' + levels.high,
      '中心　' + levels.center,
      '失效　' + levels.stop,
      '目标　' + levels.target + ' · 毛盈亏比 ≥ 2:1'].join('\n'),
    ['触发条件 · 两项都要满足',
      check(r.inZone) + ' 标记价进入区间',
      check(r.confirmed) + ' 5 分钟' + r.action + '占比 > ' + r.threshold + '%',
      '　当前占比 ' + r.share + '%'].join('\n')
  ]);
}

// Only wrap at existing separators. Keep the source's numbers, units and order intact.
function wrap(text) {
  return text.split('\n').map(line => {
    if (/^[买卖] .* × /.test(line)) return line.slice(0, 2) + line.slice(2).replaceAll('、', '\n　 ');
    if (/^各侧近 100 档/.test(line)) return '\n' + line;
    if (line.length > 32) return line.replaceAll(' · ', '\n').replaceAll('，5 分钟', '\n5 分钟');
    return line;
  }).join('\n');
}

function formatFacts(facts, setups) {
  if (!facts.length) return [];
  if (facts.length === 1 && !setups.length && !facts[0].includes('\n')) return facts;
  const blocks = facts.some(fact => fact.includes('\n')) ? facts : [facts.join('\n')];
  return blocks.map(block => {
    let reference;
    const lines = block.split('\n');
    const out = [];
    for (const line of lines) {
      const setup = setups.find(item => line === item.pair + ' · 币安永续');
      if (setup?.reference) {
        reference = setup.reference;
        out.push((out.length ? '\n📊 ' : '') + line,
          '1h 收盘 ' + reference.close + ' · ATR(14) ' + reference.atr,
          'MA20 / MA60　' + reference.fast + ' / ' + reference.slow);
      } else if (reference && line.startsWith('标记价 ' + reference.mark + ' USDT · 资金费率 ')) {
        out.push(line.split(' · ')[1]);
      } else {
        out.push(line);
      }
    }
    return '📊 ' + wrap(out.join('\n'));
  });
}

function formatAssistant({ facts = [], setups = [], analysis, notice, routed }) {
  const cards = setups.map(formatSetup);
  const body = formatFacts(facts, setups);
  const summary = analysis && '💡 AI 解读\n' + analysis.summary;
  const risk = analysis && '⚠️ 风险提示\n' + analysis.risk;
  const other = [
    analysis?.missing && '信息缺口\n' + analysis.missing,
    routed && !analysis && 'AI 识别问题，数据由本机查询。'
  ];
  const footer = [
    notice && '提示 · ' + notice,
    setups.some(s => s.reference) && '仅供模拟研究，未扣费用和滑点，未下单。'
  ];
  const full = join([...cards, ...body, summary, risk, ...other, ...footer]);
  if (full.length <= limit) return full;

  // Fit whole lines only. A long order book must not displace the risk or expiry.
  const omitted = '部分明细已省略，可按币种单独查询。';
  const priority = join([...cards, risk, ...footer, omitted]);
  if (priority.length > limit) return '⚠️ 回复过长，请一次查询一个币种。';
  let space = limit - priority.length;
  const keep = section => {
    if (!section || section.length + 2 > space) return '';
    space -= section.length + 2;
    return section;
  };
  const keptSummary = keep(summary);
  const keptOther = other.map(keep);
  const brief = [];
  for (const block of body) {
    const lines = [];
    for (const line of block.split('\n')) {
      if (line.length + 2 > space || line.startsWith('各侧近 100 档')) break;
      lines.push(line);
      space -= line.length + (lines.length === 1 ? 2 : 1);
    }
    if (lines.length > 1) brief.push(lines.join('\n').trimEnd());
  }
  return join([...cards, ...brief, keptSummary, risk, ...keptOther, ...footer, omitted]);
}

module.exports = { formatAssistant, help };
