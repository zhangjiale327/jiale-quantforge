'use strict';

// Official QQ replies are plain text. Keep whole sections and never cut a price or emoji in half.
const limit = 1800;
const join = parts => parts.filter(Boolean).join('\n\n');
const stamp = t => new Date(t).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', hour12: false, month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit'
});
const icons = { long: '🟢', short: '🔴', wait: '⏸️' };
const check = value => value ? '✅' : '○';

const help = join([
  '📋 QuantForge · 模拟盘指令',
  '📌 查询\n状态　持仓　收益\n行情　策略　风控',
  '📷 仓位分析\n私聊发单仓图，或在绑定群 @我并附图\n可追问「要全平吗」「止盈设在某个价格可以吗」「现在呢」。群内需 @我，结果全群可见',
  '📊 市场查询\nBTC 市场分析　BTC 多空比\nBTC 持仓分布　BTC 清算地图\nETH 巨鲸　SOL 挂单',
  '💬 量化助手\n分析 BTC 的方向和入场区间\n回测 ETH 最近三个月双均线\n我一共赚了多少？\n发送「清空对话」重置上下文',
  '🔐 模拟盘控制 · 需二次确认\n暂停模拟盘　恢复模拟盘　取消\n私聊管理群聊 · 绑定群　解绑群'
]);

const money = n => Number(n).toFixed(2);
const qty = n => Number(n.toPrecision(8)).toString();
const px = n => {
  const value = Number(n);
  if (!Number.isFinite(value)) return String(n ?? '');
  if (Math.abs(value) >= 1000) return value.toFixed(2);
  if (Math.abs(value) >= 1) return String(Number(value.toFixed(4)));
  return String(Number(value.toPrecision(6)));
};
const signed = n => (n > 0 ? '+' : '') + money(n);
const signedPct = n => {
  const value = Number(String(n).replace('%', ''));
  if (!Number.isFinite(value)) return String(n);
  return (value > 0 ? '+' : '') + value.toFixed(2) + '%';
};
const pad = label => label + '　';
const strategies = {
  ai_scalp: 'AI 短线 · 2U 止盈与风控', sma: '双均线', breakout: '通道突破', hold: '开仓持有'
};

function paperStamp(time) {
  return time ? '⏱ 最近扫描 ' + new Date(time).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false
  }) + '（北京时间）' : '⏱ 尚无扫描记录';
}

function watched(state) {
  if (state.settings.universe !== 'all') return state.settings.symbols;
  return Object.keys(state.positions).filter(symbol => {
    const position = state.positions[symbol];
    return position?.account.units || position?.realized;
  }).sort((a, b) => Number(Boolean(state.positions[b]?.account.units)) - Number(Boolean(state.positions[a]?.account.units)) || a.localeCompare(b));
}

function paperPnl(state, position) {
  return state.portfolio
    ? (position.realized || 0) + position.account.equity - (position.allocation || 0)
    : position.account.equity - state.settings.capital;
}

function holdingText(account) {
  if (account.liquidated) return '💥 已强平';
  if (!account.units) return '📭 空仓';
  return (account.units > 0 ? '📈 多 ' : '📉 空 ') + qty(Math.abs(account.units));
}

function coinCard(symbol, position, state, command) {
  if (!position) return '⚠️ ' + symbol + ' 暂无快照';
  const { account, price, changePct } = position;
  const pnl = paperPnl(state, position);
  const change = Number.isFinite(changePct) ? signedPct(changePct) : '暂无';
  const pct = signed(pnl / state.settings.capital * 100) + '%';
  const lines = ['🪙 ' + symbol + ' · ' + holdingText(account)];
  if (command === '行情' || command === '持仓' || command === '状态') {
    if (Number.isFinite(price)) lines.push('💵 ' + pad('现价') + px(price) + ' USDT', '📊 ' + pad('24h') + change);
  }
  if ((command === '持仓' || command === '状态') && account.units && Number.isFinite(account.entryPrice)) {
    lines.push('📥 ' + pad('开仓价') + px(account.entryPrice) + ' USDT');
  }
  if (command === '持仓') lines.push('🏦 ' + pad('权益') + money(account.equity) + ' USDT');
  if (command === '持仓' || command === '收益' || command === '状态') {
    lines.push((pnl >= 0 ? '💚 ' : '❤️ ') + pad('盈亏') + signed(pnl) + ' USDT（' + pct + '）');
  }
  if (command === '持仓' && position.reason) lines.push('📝 依据\n' + position.reason);
  return lines.join('\n');
}

function accountBlock(state) {
  if (!state.portfolio) return '';
  const pnl = state.portfolio.equity - state.settings.capital;
  return ['💰 共享账户',
    '🏦 ' + pad('总权益') + money(state.portfolio.equity) + ' USDT',
    '💵 ' + pad('可用') + money(state.portfolio.cash) + ' USDT',
    (pnl >= 0 ? '💚 ' : '❤️ ') + pad('累计盈亏') + signed(pnl) + ' USDT'].join('\n');
}

function riskBlock(state) {
  const { riskSummary } = require('../risk');
  return ['🛡️ 风控', ...riskSummary(state).map(line => {
    if (line.startsWith('⚠️') || line.startsWith('等待')) return line.startsWith('等待') ? '⏳ ' + line : line;
    if (line.includes('UTC 亏损')) return '📉 ' + line;
    return '▫️ ' + line;
  })].join('\n');
}

function formatPaper(command, state) {
  const { running, settings, positions, lastScan, errors } = state;
  const name = strategies[settings.strategy] || settings.definition?.name || settings.strategy;
  const head = [
    (running ? '🟢' : '⏸️') + ' QuantForge · 模拟盘' + command,
    (running ? '▶️ 运行中' : '⏸️ 已暂停') + (state.risk?.halted ? ' · ⚠️ 风控已熔断' : ''),
    paperStamp(lastScan)
  ];
  if (Object.keys(errors).length) head.push('⚠️ 扫描异常，以下可能包含旧快照。');
  const blocks = [head.join('\n')];
  if (command === '风控') blocks.push(riskBlock(state));
  if (command !== '风控' && (command === '状态' || command === '策略')) {
    const strategy = ['🧭 策略', name + ' · ' + settings.leverage + ' 倍',
      '🪙 ' + (settings.universe === 'all' ? '币安全部 USDT 永续' : settings.symbols.join('、'))];
    if (command === '策略') {
      if (['sma', 'breakout'].includes(settings.strategy)) strategy.push('📏 周期 ' + settings.fast + ' / ' + settings.slow);
      strategy.push(state.portfolio
        ? '📦 单笔上限 ' + settings.exposure + '%\n💰 共享初始资金 ' + settings.capital + ' USDT\n🎯 净盈利 2U 止盈'
        : '📦 保证金预算 ' + settings.exposure + '% · 单币初始资金 ' + settings.capital + ' USDT');
    }
    blocks.push(strategy.join('\n'));
  }
  if (command === '状态' || command === '持仓' || command === '收益' || command === '行情') {
    const symbols = watched(state);
    const title = { 状态: '📦 当前持仓', 持仓: '📦 持仓明细', 收益: '💰 分币收益', 行情: '📈 持仓行情' }[command];
    if (!symbols.length) blocks.push(title + '\n' + (settings.universe === 'all' ? '📭 当前没有持仓或已实现盈亏' : '⚠️ 暂无快照'));
    else blocks.push(title + '\n\n' + symbols.map(symbol => coinCard(symbol, positions[symbol], state, command)).join('\n\n'));
  }
  if (command !== '风控' && (command === '策略' || state.risk?.halted)) blocks.push(riskBlock(state));
  const account = accountBlock(state);
  if (account && command !== '行情') blocks.push(account);
  return join(blocks);
}

function formatSetup(setup) {
  const { side, pair, reference: r, expiresAt } = setup;
  const icon = icons[side] || '📍';
  if (!r) return icon + ' ' + setup.title + '\n📝 ' + wrap(setup.detail);
  const { levels } = r;
  const start = stamp(r.time), end = stamp(expiresAt);
  const expiry = end.split(' ')[0] === start.split(' ')[0] ? end.split(' ').at(-1) : end;
  return join([
    [icon + ' ' + pair + ' · ' + (side === 'long' ? '做多参考' : '做空参考'),
      '📍 ' + r.state + (r.aligned ? '' : ' · 反转待确认'),
      '💵 标记价 ' + r.mark + ' USDT',
      '⏰ 北京时间 ' + start + ' → ' + expiry + ' 到期'].join('\n'),
    ['🎯 关键价位 · USDT',
      '➡️ 入场　' + levels.low + '–' + levels.high,
      '⭕ 中心　' + levels.center,
      '🛑 失效　' + levels.stop,
      '🏁 目标　' + levels.target + ' · 毛盈亏比 ≥ 2:1'].join('\n'),
    ['🎛 触发条件 · 两项都要满足',
      check(r.inZone) + ' 标记价进入区间',
      check(r.confirmed) + ' 5 分钟' + r.action + '占比 > ' + r.threshold + '%',
      '　📊 当前占比 ' + r.share + '%'].join('\n')
  ]);
}

function sectionOf(line) {
  if (/币安永续$|市场分析$|Hyperliquid/.test(line)) return 'head';
  if (/^(最新价|24h 成交量|全体账户|大户账户|大户持仓|未平仓量|标记价|指数价|下次资金费|5 分钟主动买入|近 3 根|近 1 小时)/.test(line) ||
      /^(?:\d{4}\/)?\d{2}\/\d{2} \d{2}:\d{2}(?::\d{2})? 买 /.test(line)) return 'market';
  if (/^(5分钟|1小时|日线) /.test(line) || /^(?:\d{4}\/)?\d{2}\/\d{2} \d{2}:\d{2} 开 /.test(line)) return 'kline';
  if (/^(买一 |卖一 |各侧近 100 档|买 |卖 |订单簿)/.test(line)) return 'book';
  if (line.startsWith('北京时间 ')) return 'time';
  return 'other';
}

function expandFact(line) {
  let match;
  if ((match = /^最新价 (\S+) USDT · 24h (\S+) · 高 (\S+) \/ 低 (\S+)$/.exec(line))) {
    return ['最新价 ' + px(match[1]) + ' USDT', '24h ' + signedPct(match[2]), '高 ' + px(match[3]) + ' / 低 ' + px(match[4])];
  }
  if ((match = /^24h 成交量 (.+) · 成交额 (.+) USDT$/.exec(line))) {
    return ['24h 成交量 ' + match[1], '成交额 ' + match[2] + ' USDT'];
  }
  if ((match = /^未平仓量 (.+) · 1h (\S+) · 24h (\S+)$/.exec(line))) {
    return ['未平仓量 ' + match[1], '1h ' + signedPct(match[2]) + ' · 24h ' + signedPct(match[3])];
  }
  if ((match = /^标记价 (\S+) USDT · 资金费率 (\S+)$/.exec(line))) {
    return ['标记价 ' + px(match[1]) + ' USDT', '资金费率 ' + match[2]];
  }
  if ((match = /^指数价 (\S+) USDT$/.exec(line))) return ['指数价 ' + px(match[1]) + ' USDT'];
  if ((match = /^买一 (.+) · 卖一 (.+) · 价差 (.+)$/.exec(line))) {
    return ['买一 ' + match[1], '卖一 ' + match[2], '价差 ' + px(match[3])];
  }
  if ((match = /^(5分钟|1小时|日线) 近\d+根已收盘 · 收 (\S+) · 区间 (\S+) · 涨跌 (\S+) · 量 (.+)$/.exec(line))) {
    return [match[1] + ' 收 ' + px(match[2]) + ' · ' + signedPct(match[4]) + ' · ' + match[3]];
  }
  if ((match = /^共享总权益 (.+) USDT · 可用 (.+) USDT$/.exec(line))) {
    return ['共享总权益 ' + match[1] + ' USDT', '可用 ' + match[2] + ' USDT'];
  }
  if ((match = /^([A-Z0-9\u4e00-\u9fff]+USDT)(?:（旧快照）)? (-?[\d.]+) USDT（(-?[\d.]+%)）$/.exec(line))) {
    const stale = line.includes('（旧快照）') ? '（旧快照）' : '';
    return [match[1] + stale, '盈亏 ' + signed(+match[2]) + ' USDT（' + signedPct(match[3]) + '）'];
  }
  return [line];
}

function decorateFact(line) {
  if (/币安永续$/.test(line)) return '📊 ' + line;
  if (line.startsWith('最新价 ')) return '💰 ' + line;
  if (line.startsWith('24h 成交量')) return '📦 ' + line;
  if (line.startsWith('24h ')) return '📊 ' + line;
  if (line.startsWith('高 ')) return '📈 ' + line;
  if (line.startsWith('成交额 ')) return '📦 ' + line;
  if (/^(全体账户|大户账户|大户持仓)/.test(line)) return '⚖️ ' + line;
  if (line.startsWith('未平仓量')) return '📌 ' + line;
  if (line.startsWith('1h ')) return '📌 ' + line;
  if (line.startsWith('标记价 ')) return '💸 ' + line;
  if (line.startsWith('资金费率 ')) return '💸 ' + line;
  if (line.startsWith('指数价 ')) return '📐 ' + line;
  if (line.startsWith('下次资金费')) return '🕐 ' + line;
  if (line.startsWith('5 分钟主动买入')) return '🔥 ' + line;
  if (line.startsWith('近 3 根') || line.startsWith('近 1 小时')) return '📶 ' + line;
  if (/^(?:\d{4}\/)?\d{2}\/\d{2} \d{2}:\d{2}(?::\d{2})? 买 /.test(line)) return '　' + line;
  if (/^(5分钟|1小时|日线) /.test(line)) return '🕯 ' + line;
  if (/^(收 |涨跌 )/.test(line)) return '　' + line;
  if (/^(?:\d{4}\/)?\d{2}\/\d{2} \d{2}:\d{2} 开 /.test(line)) return '　' + line;
  if (line.startsWith('买一 ')) return '📥 ' + line;
  if (line.startsWith('卖一 ')) return '📤 ' + line;
  if (line.startsWith('价差 ')) return '📏 ' + line;
  if (line.startsWith('各侧近 100 档')) return '🧱 ' + line;
  if (line.startsWith('买 ')) return '📥 ' + line;
  if (line.startsWith('卖 ')) return '📤 ' + line;
  if (line.startsWith('订单簿')) return '📚 ' + line;
  if (line.startsWith('北京时间 ')) return '⏱ ' + line;
  if (/查询失败|暂无|请核对/.test(line)) return '⚠️ ' + line;
  if (line === '模拟盘运行中') return '▶️ 模拟盘运行中';
  if (line === '模拟盘已暂停') return '⏸️ 模拟盘已暂停';
  if (line.startsWith('最近扫描 ') || line === '还没有扫描记录') return '⏱ ' + line;
  if (line.startsWith('共享总权益 ')) return '🏦 ' + line;
  if (line.startsWith('可用 ')) return '💵 ' + line;
  if (line.startsWith('已统计 ')) return '📊 ' + line;
  if (line.startsWith('盈亏 ')) return (/盈亏 -/.test(line) ? '❤️ ' : '💚 ') + line;
  if (/^[A-Z0-9\u4e00-\u9fff]+USDT/.test(line)) return '🪙 ' + line;
  return line;
}

// Only wrap at existing separators. Keep the source's numbers, units and order intact.
function wrap(text) {
  return text.split('\n').map(line => {
    const prefix = /^(📥 |📤 )/.exec(line)?.[1] || '';
    const book = prefix ? line.slice(prefix.length) : line;
    if (/^[买卖] .* × /.test(book)) return prefix + book.slice(0, 2) + book.slice(2).replaceAll('、', '\n　 ');
    if (/^(🧱 )?各侧近 100 档/.test(line)) return '\n' + line;
    if (/^(🕯 )?(5分钟|1小时|日线|1h 收盘)/.test(line) || /^　/.test(line)) return line;
    if (/^(?:\d{4}\/)?\d{2}\/\d{2} \d{2}:\d{2}/.test(line.trim())) {
      return line.replaceAll(' · ', '\n').replaceAll('，5 分钟', '\n5 分钟');
    }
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
    let section = '';
    for (const line of lines) {
      const setup = setups.find(item => line === item.pair + ' · 币安永续');
      if (setup?.reference) {
        reference = setup.reference;
        out.push((out.length ? '\n' : '') + '📊 ' + line,
          '🕯 1h 收盘 ' + reference.close + ' · ATR(14) ' + reference.atr,
          '📈 MA20 / MA60　' + reference.fast + ' / ' + reference.slow);
        section = 'head';
        continue;
      }
      if (reference && line.startsWith('标记价 ' + reference.mark + ' USDT · 资金费率 ')) {
        out.push('💸 ' + line.split(' · ')[1]);
        continue;
      }
      const next = sectionOf(line);
      if (next === 'market' && section !== 'market') out.push((out.length ? '\n' : '') + '📈 行情');
      if (next === 'kline' && section !== 'kline') out.push((out.length ? '\n' : '') + '🕯 K 线走势');
      if (next === 'book' && section !== 'book') out.push((out.length ? '\n' : '') + '📚 盘口深度');
      for (const piece of expandFact(line)) out.push(decorateFact(piece));
      if (next !== 'other') section = next;
    }
    return wrap(out.join('\n'));
  });
}

function formatAssistant({ facts = [], setups = [], analysis, notice, routed }) {
  const cards = setups.map(formatSetup);
  const body = formatFacts(facts, setups);
  const summary = analysis && ((analysis.risk ? '💡 AI 解读\n' : '💬 AI 解读\n') + analysis.summary);
  const risk = analysis?.risk && '⚠️ 风险提示\n' + analysis.risk;
  const other = [
    analysis?.missing && '🔎 信息缺口\n' + analysis.missing,
    routed && !analysis && '🤖 AI 识别问题，数据由本机查询。'
  ];
  const footer = [
    notice && 'ℹ️ 提示 · ' + notice,
    setups.some(s => s.reference) && '📝 仅供模拟研究，未扣费用和滑点，未下单。'
  ];
  const full = join([...cards, ...body, summary, risk, ...other, ...footer]);
  if (full.length <= limit) return full;

  // Fit whole lines only. A long order book must not displace the risk or expiry.
  const omitted = '✂️ 部分明细已省略，可按币种单独查询。';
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
      if (line.startsWith('　') || /各侧近 100 档|^(📥 |📤 )?[买卖] /.test(line)) continue;
      if (line.length + 2 > space) break;
      lines.push(line);
      space -= line.length + (lines.length === 1 ? 2 : 1);
    }
    if (lines.length > 1) brief.push(lines.join('\n').trimEnd());
  }
  return join([...cards, ...brief, keptSummary, risk, ...keptOther, ...footer, omitted]);
}

module.exports = { formatAssistant, formatPaper, help };
