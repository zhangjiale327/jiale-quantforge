'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { scanScalp, profitTarget } = require('./scalp');

const schema = 1;
const promptVersion = 'ai_scalp/v1';
const engine = createHash('sha256').update(fs.readFileSync(require.resolve('./scalp')))
  .update(fs.readFileSync(require.resolve('./risk'))).update(fs.readFileSync(require.resolve('../engine'))).digest('hex');
const copy = value => JSON.parse(JSON.stringify(value));
const idPattern = /^\d{13}-[a-f0-9-]{36}$/;
const fields = (source, names) => Object.fromEntries(Object.entries(source).filter(([key]) => names.includes(key)));

// Keep the simulator inputs, never the event history, user chats, CLI environment or notification settings.
function account(state) {
  return fields(state, ['settings', 'running', 'portfolio', 'positions', 'risk']);
}

function quoteSnapshot(quote) {
  const value = fields(quote, ['symbol', 'time', 'price', 'mark', 'changePct', 'nextFundingTime']);
  value.rules = fields(quote.rules, ['lot', 'minQty', 'minNotional']);
  value.funding = quote.funding?.map(item => fields(item, ['time', 'rate', 'price', 'estimated'])) || [];
  value.recent = quote.recent?.map(row => fields(row, ['time', 'open', 'high', 'low', 'close', 'volume']));
  return value;
}

function resultOf(updated, previous, checks) {
  const events = updated.events.filter(item => !previous.events.includes(item));
  return copy({ ...account(updated), checks, events, errors: updated.errors, lastScan: updated.lastScan });
}

async function recordScalp(state, quoteFor, ask, clock, audit) {
  const { enabled, provider, model } = audit.config;
  const input = copy(account(state));
  const quotes = {}, times = [], checks = {}, universe = {};
  let call = null;
  const now = () => {
    const t = clock();
    times.push(t);
    return t;
  };
  async function fetchQuote(symbol, ...args) {
    try {
      const quote = await quoteFor(symbol, ...args);
      quotes[symbol] = { value: quoteSnapshot(quote) };
      return quote;
    } catch (error) {
      quotes[symbol] = { error: error.message };
      throw error;
    }
  }
  // Some feeds select candidates from a market-wide snapshot before requesting candles.
  for (const method of ['list', 'board']) {
    if (typeof quoteFor[method] !== 'function') continue;
    fetchQuote[method] = async () => {
      const rows = await quoteFor[method]();
      universe[method] = rows;
      return rows;
    };
  }
  async function request(prompt, parse) {
    call = { prompt, startedAt: Date.now() };
    try {
      if (!ask) throw new Error('模型尚未配置');
      const decisions = await ask(prompt, raw => {
        const parsed = parse(raw);
        // Persist only the validated inner response, never arbitrary CLI stdout/stderr.
        call.response = raw;
        return parsed;
      });
      call.decisions = Object.fromEntries(decisions);
      return decisions;
    } catch (error) {
      call.error = error.message;
      throw error;
    } finally {
      call.durationMs = Date.now() - call.startedAt;
    }
  }
  const updated = await scanScalp(state, fetchQuote, request, now, checks);
  const result = resultOf(updated, state, checks);
  if (!call && !Object.keys(checks).length && !result.events.some(e => e.trade || e.risk)) return updated;
  const id = String(times[0]).padStart(13, '0') + '-' + randomUUID();
  audit.record = copy({
    schema, id, time: times[0], strategy: 'ai_scalp', promptVersion, engine, profitTarget,
    model: { enabled, provider, model }, input, quotes, universe, times, call, result
  });
  for (const event of updated.events) {
    if (!state.events.includes(event) && event.type !== 'move') event.decisionId = id;
  }
  return updated;
}

// Replay the actual simulator against a frozen clock and exchange. No service, network or ledger is reachable.
async function replay(record) {
  if (record.schema !== schema || record.strategy !== 'ai_scalp') throw new Error('暂不支持此记录版本');
  const { call, quotes, times } = record;
  let cursor = 0, prompt = null, decisions = null;
  const checks = {};
  const before = { ...copy(record.input), events: [], errors: {} };
  const quoteFor = async symbol => {
    const item = quotes[symbol];
    if (item.error) throw new Error(item.error);
    return copy(item.value);
  };
  for (const method of ['list', 'board']) {
    if (record.universe?.[method]) quoteFor[method] = () => copy(record.universe[method]);
  }
  const answer = async (text, parse) => {
    prompt = text;
    if (call?.error) throw new Error(call.error);
    const parsed = parse(call?.response);
    decisions = Object.fromEntries(parsed);
    return parsed;
  };
  const now = () => {
    if (!Number.isSafeInteger(times[cursor])) throw new Error('回放时钟记录不完整');
    return times[cursor++];
  };
  const updated = await scanScalp(before, quoteFor, answer, now, checks);
  const result = resultOf(updated, before, checks);
  const differences = [];
  if (cursor !== times.length) differences.push('时钟');
  if (prompt !== (call?.prompt ?? null)) differences.push('模型输入');
  if (!isDeepStrictEqual(decisions, call?.decisions ?? null)) differences.push('模型决策');
  for (const [key, name] of Object.entries({
    checks: '执行判断', events: '事件与成交', portfolio: '账户权益', positions: '持仓',
    risk: '风控', running: '运行状态', errors: '行情异常', lastScan: '扫描时间'
  })) {
    if (!isDeepStrictEqual(result[key], record.result[key])) differences.push(name);
  }
  return { matched: !differences.length, sameEngine: record.engine === engine, differences, result };
}

function summary(record) {
  const { id, time, call, result, applied } = record;
  const symbols = new Set([...Object.keys(result.checks), ...result.events.filter(e => e.trade).map(e => e.symbol)]);
  const trades = result.events.filter(e => e.trade);
  const outcome = !applied ? '暂停时丢弃' : result.risk.halted ? '风控熔断' :
    call?.error ? '模型失败' : trades.length ? '模拟成交 ' + trades.length + ' 笔' :
    Object.values(result.checks).some(c => c.code !== 'skip') ? '未执行' : '模型跳过';
  return { id, time, symbols: [...symbols], outcome, model: record.model.model, equity: result.portfolio.equity };
}

function createDecisionStore(dataDir, limit = 500) {
  const dir = path.join(dataDir, 'decisions');
  const file = id => path.join(dir, id + '.json');
  let latest = null, warning = '';
  function ids() {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile() && entry.name.endsWith('.json'))
      .map(entry => entry.name.slice(0, -5)).filter(id => idPattern.test(id)).sort().reverse();
  }
  function read(id) {
    if (!idPattern.test(id) || !fs.lstatSync(file(id), { throwIfNoEntry: false })?.isFile()) {
      throw new Error('决策记录不存在或已过期');
    }
    const record = JSON.parse(fs.readFileSync(file(id), 'utf8'));
    if (record.id !== id || record.schema !== schema) throw new Error('记录格式异常');
    return record;
  }
  function save(record, applied) {
    if (!record) return;
    try {
      if (!idPattern.test(record.id)) throw new Error('记录编号无效');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const target = file(record.id);
      fs.writeFileSync(target + '.tmp', JSON.stringify({ ...record, applied }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(target + '.tmp', target);
      latest = record.id;
      for (const expired of ids().slice(limit)) fs.unlinkSync(file(expired));
      warning = '';
    } catch {
      // A journal disk error must never interrupt risk exits or alert delivery.
      warning = 'AI 决策记录保存或清理失败，请检查本机磁盘与目录权限。';
    }
  }
  function list(before) {
    const all = ids();
    const start = before ? all.indexOf(before) + 1 : 0;
    const page = all.slice(start, start + 10);
    const items = page.map(id => {
      try { return summary(read(id)); }
      catch { return { id, time: Number(id.slice(0, 13)), symbols: [], outcome: '记录损坏' }; }
    });
    return { items, total: all.length, next: start + page.length < all.length ? page.at(-1) : null };
  }
  return { save, read, list, status: () => ({ latest, warning }) };
}

module.exports = { recordScalp, replay, createDecisionStore };
