'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { initialState, scalpDefaults, scan } = require('../bot/robot');
const { replay, createDecisionStore } = require('../bot/decisions');

const base = Date.UTC(2026, 11, 30, 7);
const symbols = ['BTCUSDT', 'ETHUSDT'];
const start = overrides => ({ ...initialState({ ...scalpDefaults, symbols, ...overrides }), running: true });
const config = { enabled: true, model: 'demo-v1', provider: 'cursor-cli', cliPath: '/private/secret', token: 'NO_STORE' };
const quote = (symbol, time, price = 10) => ({
  symbol, price, mark: price, changePct: 0.8, time, nextFundingTime: time + 3600000,
  funding: [], rules: { lot: 0.001, minQty: 0.001, minNotional: 5 },
  recent: Array.from({ length: 24 }, (_, i) => ({
    time: Math.floor(time / 300000) * 300000 - (24 - i) * 300000, open: 10, high: 11, low: 9, close: price, volume: 100
  }))
});
const answer = (actions = ['long', 'short']) => async (prompt, parse) => {
  const { candidates } = JSON.parse(prompt.split('\n').at(-1));
  return parse(JSON.stringify({ decisions: candidates.map(({ symbol }, i) =>
    ({ symbol, action: actions[i], reason: '信号测试' })) }));
};

async function run({ state = start(), time = base, source = s => quote(s, time), ask = answer(), now = () => time } = {}) {
  const audit = { config };
  const updated = await scan(state, async () => source, ask, now, audit);
  return { updated, record: audit.record };
}

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-decisions-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('多币决策保存实际提示词、回复和逐笔预算；重启后断网复盘不修改账本或再次调用模型', async t => {
  let calls = 0, prompt;
  const state = start();
  state.events.push({ message: 'NO_STORE' });
  state.channels = ['NO_STORE'];
  const { updated, record } = await run({ state, ask: (text, parse) => {
    calls++;
    prompt = text;
    return answer()(text, parse);
  } });
  assert.equal(record.call.prompt, prompt);
  assert.equal(record.model.model, 'demo-v1');
  assert.ok(record.engine && record.promptVersion && record.id);
  assert.equal(record.quotes.BTCUSDT.value.recent.length, 24);
  assert.equal(record.call.decisions.ETHUSDT.action, 'short');
  assert.equal(record.result.checks.BTCUSDT.budget, 10);
  assert.ok(record.result.checks.ETHUSDT.budget < 10);
  assert.equal(record.result.events.filter(e => e.trade).length, 2);
  assert.ok(updated.events.filter(e => e.trade).every(e => e.decisionId === record.id));
  assert.doesNotMatch(JSON.stringify(record), /NO_STORE|private\/secret/);
  const dir = temp(t);
  createDecisionStore(dir).save(record, true);
  const store = createDecisionStore(dir);
  const file = path.join(dir, 'decisions', record.id + '.json');
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  const original = JSON.stringify(updated);
  t.mock.method(globalThis, 'fetch', assert.fail);
  const result = await replay(store.read(record.id));
  assert.deepEqual(result.differences, []);
  assert.equal(result.matched, true);
  assert.equal(result.sameEngine, true);
  assert.equal(calls, 1);
  assert.equal(JSON.stringify(updated), original);
  assert.deepEqual(store.read(record.id), { ...record, applied: true });
});

test('重放使用当时的时钟，保留模型选择和行情过期拒绝开仓的区别', async () => {
  let time = base;
  const { record } = await run({ now: () => time, ask: (prompt, parse) => {
    time += 90001;
    return answer(['long', 'skip'])(prompt, parse);
  } });
  assert.equal(record.result.checks.BTCUSDT.code, 'stale');
  assert.equal(record.result.checks.ETHUSDT.code, 'skip');
  assert.equal(record.result.portfolio.reserved, 0);
  assert.equal((await replay(record)).matched, true);
});

test('非法回复及模型失败只保存失败信息，回放不产生虚假成交', async () => {
  for (const ask of [async () => { throw new Error('今日模型调用已达上限'); },
    async (_, parse) => parse('{"decisions":[]}')]) {
    const { record } = await run({ ask });
    assert.ok(record.call.error);
    assert.equal(record.call.response, undefined);
    assert.equal(record.result.checks.ETHUSDT.code, 'error');
    const result = await replay(record);
    assert.equal(result.matched, true);
    assert.equal(result.result.portfolio.cash, 100);
  }
});

test('开仓门槛拦截可回放，同一根 K 线空轮询不会重复写记录', async () => {
  const { record } = await run({ state: start({ exposure: 1 }), ask: assert.fail });
  assert.equal(record.call, null);
  assert.equal(record.result.checks.BTCUSDT.code, 'minimum');
  assert.equal((await replay(record)).matched, true);
  const first = await run({ ask: answer(['skip', 'skip']) });
  const second = await run({ state: first.updated, time: base + 60000, ask: assert.fail });
  assert.equal(second.record, undefined);
});

test('带有资金费和行情缺失的组合熔断、后续补平均可独立回放', async () => {
  const first = await run({ state: start({ dailyLossLimitUsdt: 1 }) });
  const second = await run({ state: first.updated, time: base + 300000, ask: assert.fail, source: async s => {
    if (s === 'ETHUSDT') throw new Error('报价缺失');
    return { ...quote(s, base + 300000, 8), recent: undefined,
      funding: [{ time: base + 180000, price: 10, rate: 0.001 }] };
  } });
  assert.equal(second.record.call, null);
  assert.ok(second.record.result.risk.halted);
  assert.deepEqual(second.record.result.risk.pending, ['ETHUSDT']);
  assert.equal(second.record.result.errors.ETHUSDT, '报价缺失');
  assert.equal((await replay(second.record)).matched, true);
  const last = await run({ state: second.updated, time: base + 360000, ask: assert.fail });
  assert.equal(last.record.result.portfolio.reserved, 0);
  assert.equal((await replay(last.record)).matched, true);
});

test('回放指出输入、持仓或权益差异并提示引擎版本变化', async () => {
  const { record } = await run();
  record.call.prompt += ' changed';
  record.result.portfolio.equity++;
  record.result.positions.BTCUSDT.account.units = 0;
  record.engine = 'previous';
  const result = await replay(record);
  assert.equal(result.matched, false);
  assert.equal(result.sameEngine, false);
  assert.deepEqual(result.differences, ['模型输入', '账户权益', '持仓']);
  await assert.rejects(replay({ ...record, schema: 999 }), /版本/);
});

test('本机归档按上限轮换、分页，拒绝任意路径，暂停丢弃与损坏记录可区分', async t => {
  const dir = temp(t);
  const store = createDecisionStore(dir, 11);
  const { record } = await run();
  for (let i = 0; i < 13; i++) {
    const id = (base + i) + record.id.slice(13);
    store.save({ ...record, id, time: base + i }, i !== 12);
  }
  const first = store.list();
  assert.equal(first.total, 11);
  assert.equal(first.items.length, 10);
  assert.equal(first.items[0].outcome, '暂停时丢弃');
  assert.equal(store.list(first.next).items.length, 1);
  assert.throws(() => store.read(record.id), /过期/);
  assert.throws(() => store.read('../paper'), /不存在/);
  assert.doesNotMatch(JSON.stringify(first), /prompt|response|candles/);
  fs.writeFileSync(path.join(dir, 'decisions', first.items[0].id + '.json'), '{');
  assert.equal(store.list().items[0].outcome, '记录损坏');
  const broken = createDecisionStore(path.join(dir, 'decisions', first.items[0].id + '.json'));
  broken.save(record, true);
  assert.match(broken.status().warning, /失败/);
});
