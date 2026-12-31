'use strict';

const { intents, maskQuestion } = require('../position-intent');

const excluded = /模拟盘|回测|策略|绑定|暂停|恢复|确认\s*\d|多空比|清算地图|持仓分布|市场分析|巨鲸|^\S+\s*挂单$|^仓位\s/;
const closing = /平仓|全平|平完|平掉|平一半|平一部分|平\s*\d+\s*[%％成]|减仓|清仓|出场|离场|止赚|落袋|要平吗|先平|该平|要不要平|要不要走|该走|跑不跑|能不能拿|还能拿|继续拿/;
const exit = text => closing.test(text) || /拿着|持有|怎么做|怎么操作|怎么办|怎么处理|怎么弄/.test(text);
const closeAll = /全部(?:平|出|走|止盈)|全平|全仓(?:平|止盈)|全都平|清仓|平完/;
const update = /现在呢|然后呢|有变化|变了吗|最新情况|更新一下|再看|再分析|重新分析|复盘一下/;
const risk = /强平|爆仓|风险|回撤|回吐|保本|还能扛|扛得住/;
const pnl = /赚多少|亏多少|盈亏|浮盈|浮亏|挣多少|赚了多少|亏了多少/;
const topic = /这(?:笔|单|个仓)|现在该|接下来|为什么|我(?:的)?(?:持仓|仓位|空单|多单)|利润|跑了|撤了|先走|还要等|还能等|扛不扛|继续等|见好就收|收手|跑吗|再等等|先撤|格局一下|留不留|撤不撤|先出|出不出/;
const profit = /止盈|目标价|\bTP\b/i;
const stop = /止损|防守位|\bSL\b/i;
const scenario = /反弹|回调|(?:跌|涨|回|反抽|价格|如果)?到(?:了|达)?\s*[.\d]|跌破|突破|回落到/;
const abbreviated = /^(?:那|换成|改成|如果是|那换成)?\s*\d*\.?\d+\s*(?:呢|怎么样|行吗|可以吗|如何)?[。?？!！]*$/;
const why = /^(?:那|那是)?(?:为什么|为啥|怎么说|原因呢|理由呢|有啥依据|为什么呢)[？?。]*$/;

// Exit questions must never fall back to an entry setup from ordinary chat history.
function needsPosition(text) {
  if (/模拟盘|回测|^仓位(?:\s|$)|未平仓量|平仓记录|平仓通知/.test(text)) return false;
  if (/这(?:笔|单)|我的(?:仓位|空单|多单)|^反弹到/.test(text)) return true;
  if (/什么是|是什么意思|如何计算|有何区别|有什么区别/.test(text)) return false;
  if (closing.test(text) || closeAll.test(text)) return true;
  if (/^那?\d+(?:\.\d+)?\s*呢/.test(text)) return true;
  return (profit.test(text) || stop.test(text)) && /\d|我想|我该|我准备|我的|设在|设置在|放在|挂在|改成/.test(text) &&
    !/开仓|入场|进场|开多|开空/.test(text);
}

function followUp(text) {
  return needsPosition(text) || (!excluded.test(text) &&
    (exit(text) || [update, risk, pnl, topic, profit, stop, scenario, abbreviated, why].some(re => re.test(text))));
}

function mentionedSymbol(text) {
  const token = text.toUpperCase().match(/\b[A-Z]{2,28}\b/g)?.find(word =>
    !['AI', 'USDT', 'MA', 'ROI', 'TP', 'SL', 'EMA'].includes(word));
  return token && (token.endsWith('USDT') ? token : token + 'USDT');
}

// Only retain a single unambiguous target, never the original text or a guessed position.
function targetRequest(text) {
  if (!needsPosition(text)) return;
  const { level } = priceInput(text);
  const tp = profit.test(text), sl = stop.test(text);
  if (!level || (tp && sl) || !(tp || sl || closing.test(text))) return;
  return { intent: tp ? 'profit' : sl ? 'stop' : 'scenario', level, full: closeAll.test(text), symbol: mentionedSymbol(text) };
}

// A price has to come from this message. Do not interpret percentages, position sizes or leverage as prices.
function priceInput(text) {
  const clean = text.normalize('NFKC').replace(/\b(?:MA|EMA)\d+\b/gi, '');
  const numbers = [...clean.matchAll(/[+-]?(?:\d+(?:\.\d+)?|\.\d+)/g)];
  const values = numbers.filter(m => {
    const prefix = clean.slice(0, m.index).trimEnd();
    if (/(?:仓量|仓位大小|数量|本金|保证金|盈利|浮盈|亏损|浮亏|赚|亏)(?:了|是|为)?$/.test(prefix)) return false;
    const tail = clean.slice(m.index + m[0].length).trimStart();
    return !/^(?:%|倍|[x×]|成|手|张|个|枚|份|分(?:钟)?|小时|天|秒|日|次|根|万|千|[kK]|点)/i.test(tail);
  });
  if (!numbers.length) return {};
  if (!values.length) return { unitsOnly: true };
  const level = Number(values[0][0]);
  if (values.length !== 1 || /\d,\d|\d\.(?!\d)|\d[eE][+-]?\d/.test(clean) || !(level >= 1e-12 && level <= 1e12)) return { invalid: true };
  return { level };
}

async function askIntent(question) {
  const origin = 'http://127.0.0.1:8768';
  const res = await fetch(origin + '/api/position/question', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ question }), redirect: 'error', signal: AbortSignal.timeout(15000)
  });
  if (res.ok) return (await res.json()).intent;
}

async function interpret(text, last, classify = askIntent) {
  const tp = profit.test(text), sl = stop.test(text);
  const { level, invalid, unitsOnly } = priceInput(text);
  const full = closeAll.test(text);
  const previous = last?.question;
  if (why.test(text)) return { ...(previous || { intent: 'exit' }), explain: true };
  if (invalid || (tp && sl) || (unitsOnly && (tp || sl || scenario.test(text)))) return { intent: 'clarify' };
  if (abbreviated.test(text) && level) {
    return { intent: previous?.level ? previous.intent : 'scenario', level, full: previous?.full || false };
  }
  let intent;
  if (tp || sl) intent = tp ? 'profit' : 'stop';
  else if (level && (scenario.test(text) || exit(text) || pnl.test(text))) intent = 'scenario';
  else if (risk.test(text)) intent = 'risk';
  else if (pnl.test(text)) intent = 'pnl';
  else if (exit(text)) intent = 'exit';
  else if (update.test(text)) intent = 'update';
  else {
    const masked = maskQuestion(text);
    try {
      const guess = masked && await classify(masked);
      if (intents.includes(guess) && guess !== 'unknown') intent = guess;
    } catch { /* Model unavailable or busy. Keep the conversation local. */ }
    intent ||= level ? 'scenario' : /这(?:笔|单|个仓)|接下来|现在该|跑|撤|走|收手|等|格局|留不留|见好就收/.test(text) ? 'exit' : 'clarify';
  }
  if (intent === 'update' && previous?.level) return { ...previous, refresh: true };
  return { intent, level, full };
}

module.exports = { followUp, interpret, priceInput, needsPosition, mentionedSymbol, targetRequest };
