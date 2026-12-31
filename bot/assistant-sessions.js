'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const maxSessions = 100;
const maxTurns = 24;
const defaultMinutes = 1440;
const tools = {
  status: '模拟盘状态', portfolio: '持仓', pnl: '盈亏', risk: '风控', strategy: '策略',
  market: '市场分析', depth: '挂单', distribution: '持仓分布', liquidation: '清算地图',
  whales: '巨鲸', ranking: '涨跌榜', backtest: '回测'
};
const strategies = ['current', 'sma', 'breakout', 'hold'];
const warning = '对话上下文未能写入本机磁盘，请检查目录权限和可用空间。';

function keyFor(session) {
  if (typeof session !== 'string' || !/^[a-zA-Z0-9_-]{16,72}$/.test(session)) throw new Error('会话编号无效');
  return createHash('sha256').update(session).digest('hex');
}

// Restore only known read-only queries. Financial data is queried again on every follow-up.
function validPlan(plan) {
  if (plan === null) return true;
  if (typeof plan?.tool !== 'string' || !Object.hasOwn(tools, plan.tool) ||
      !Array.isArray(plan.symbols) || plan.symbols.length > 2 ||
      !plan.symbols.every(s => typeof s === 'string' && /^[\p{L}\p{N}]{1,28}USDT$/u.test(s))) return false;
  if (plan.tool === 'backtest' && (!Number.isInteger(plan.days) || plan.days < 2 || plan.days > 365 ||
      !strategies.includes(plan.strategy) || (plan.other && !strategies.includes(plan.other)))) return false;
  return Object.keys(plan).every(key => ['tool', 'symbols', 'days', 'strategy', 'other', 'compare', 'withMarket', 'rising'].includes(key));
}

function validRecord(value) {
  return value && validPlan(value.plan) && Array.isArray(value.turns) &&
    value.turns.length > 0 && value.turns.length <= maxTurns && value.turns.every(turn =>
      Number.isSafeInteger(turn?.time) && typeof turn.question === 'string' && turn.question.length <= 300 &&
      typeof turn.summary === 'string' && turn.summary.length <= 1200 &&
      typeof turn.topic === 'string' && turn.topic.length <= 128);
}

function rememberedReply(answer, topic) {
  const summary = String(answer?.analysis?.summary || '').replace(/\s+/g, ' ').trim();
  if (summary) return summary.slice(0, 1200);
  if (topic) return ('已查询 ' + topic).slice(0, 1200);
  return '';
}

function publicTurns(turns) {
  return turns.map(turn => ({
    question: turn.question,
    reply: turn.summary || (turn.topic ? '已查询 ' + turn.topic : ''),
    topic: turn.topic
  }));
}

function createSessions({ dataDir, now = Date.now, ttlMinutes } = {}) {
  const minutes = Number(ttlMinutes);
  const ttl = (Number.isInteger(minutes) && minutes >= 1 && minutes <= 43200 ? minutes : defaultMinutes) * 60000;
  const file = dataDir && path.join(dataDir, 'assistant-sessions.json');
  const entries = new Map();
  let dirty = false;

  function persist() {
    if (!file || !dirty) return true;
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: [...entries] }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, file);
      dirty = false;
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch {}
      return false;
    }
  }

  function prune() {
    const time = now();
    for (const [key, value] of entries) {
      const age = time - value.turns.at(-1).time;
      if (age >= ttl || age < 0) {
        entries.delete(key);
        dirty = true;
      }
    }
    while (entries.size > maxSessions) {
      entries.delete(entries.keys().next().value);
      dirty = true;
    }
    return persist();
  }

  if (file && fs.existsSync(file)) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.version !== 1 || !Array.isArray(saved.entries)) throw new Error();
      for (const item of saved.entries) {
        if (!Array.isArray(item) || !/^[a-f0-9]{64}$/.test(item[0]) || !validRecord(item[1])) {
          dirty = true;
          continue;
        }
        entries.set(item[0], item[1]);
      }
      prune();
    } catch {
      console.warn('对话记录无法读取，当前会话将从空白开始。');
    }
  }

  function get(session) {
    const key = keyFor(session);
    prune();
    const record = entries.get(key);
    if (!record) return null;
    const turn = record.turns.at(-1);
    return { plan: record.plan, last: turn.question, reply: turn.summary, history: publicTurns(record.turns) };
  }

  function remember(session, plan, question, answer) {
    const key = keyFor(session);
    prune();
    const topic = plan ? [...plan.symbols, tools[plan.tool], plan.days && plan.days + ' 天'].filter(Boolean).join(' · ') : '';
    const turn = { time: now(), question, summary: rememberedReply(answer, topic), topic };
    const turns = [...(entries.get(key)?.turns || []), turn].slice(-maxTurns);
    entries.delete(key);
    entries.set(key, { plan, turns });
    dirty = true;
    if (!prune()) answer.notice = [answer.notice, warning].filter(Boolean).join(' ');
    return answer;
  }

  function clear(session) {
    entries.delete(keyFor(session));
    dirty = true;
    return persist();
  }

  function history(session) {
    const key = keyFor(session);
    const stored = prune();
    const turns = entries.get(key)?.turns || [];
    return { turns: structuredClone(turns), ttlMinutes: ttl / 60000, maxTurns, warning: stored ? '' : warning };
  }

  return { get, remember, clear, history, prune };
}

module.exports = { createSessions };
