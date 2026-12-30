'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  allowedInput, mergeJobs, parseModelOutput, inspectCliHelp, promptFor, createAiService, createCliProvider
} = require('../bot/ai.js');

const now = Date.UTC(2026, 11, 30, 3);
const position = {
  symbol: 'BTCUSDT', time: now - 1000, price: 100, mark: 100.2, changePct: 5.2,
  signal: { date: '2026-12-29', close: 96, target: -1, fastMA: 95, slowMA: 110 },
  account: { equity: 10000, units: -1 }, reason: '自定义说明不应上传'
};
const previous = { running: true, positions: { BTCUSDT: { ...position, signal: { ...position.signal, target: 1 } } } };
const updated = { running: true, errors: {}, positions: { BTCUSDT: position } };

function moveEvent(time = now - 1000) {
  return { type: 'move', symbol: 'BTCUSDT', time, price: 100, changePct: 5.2, message: '上涨' };
}
function signalEvent(time = now - 1000, target = -1) {
  return {
    type: 'signal', symbol: 'BTCUSDT', time, price: 100, changePct: 5.2,
    message: '反向', signal: { date: '2026-12-29', target, close: 96, fastMA: 95, slowMA: 110 }
  };
}

test('解读输入只保留校验后的行情字段，过滤资金、密钥和自定义文本', () => {
  const input = allowedInput(moveEvent(), {
    ...position, webhook: 'https://example', definition: { name: '私有策略' }
  }, previous, now);
  assert.deepEqual(Object.keys(input).sort(), [
    'category', 'change24hPct', 'dailySignal', 'kind', 'markUSDT', 'priceUSDT', 'quoteUTC', 'symbol'
  ]);
  assert.equal(input.dailySignal.strategyTarget, '做空');
  const prompt = promptFor({ symbol: 'BTCUSDT', categories: ['move'], inputs: [input] });
  assert.doesNotMatch(prompt, /account|equity|webhook|私有策略|自定义说明/);
  assert.equal(allowedInput(moveEvent(), { ...position, time: now - 180001 }, previous, now), null);
});

test('暂停、行情错误和重复事件不会进入分析队列', async () => {
  const calls = [];
  const ai = createAiService({
    config: { enabled: true, provider: 'mock', dailyLimit: 10, timeoutMs: 1000, notify: false },
    now: () => now,
    provider: async job => { calls.push(job.symbol); return { summary: '摘要足够长', risk: '风险说明', missing: '无' }; }
  });
  ai.consider({ previous, updated: { ...updated, running: false }, events: [moveEvent()] });
  ai.consider({ previous, updated: { ...updated, errors: { BTCUSDT: '超时' } }, events: [moveEvent()] });
  await ai.flush();
  assert.equal(calls.length, 0);

  ai.consider({ previous, updated, events: [moveEvent()] });
  await ai.flush();
  ai.consider({ previous, updated, events: [moveEvent()] });
  await ai.flush();
  assert.equal(calls.length, 1);
  assert.equal(ai.snapshot().results[0].status, 'ready');
});

test('同币同轮合并，涨跌幅冷却不会吞掉新的反向信号', async () => {
  const calls = [];
  let current = now;
  const ai = createAiService({
    config: { enabled: true, provider: 'mock', dailyLimit: 10, timeoutMs: 1000, notify: false },
    now: () => current,
    provider: async job => {
      calls.push(job.categories.slice());
      return { summary: '摘要足够长', risk: '风险说明', missing: '无' };
    }
  });
  ai.consider({ previous, updated, events: [moveEvent(), signalEvent()] });
  await ai.flush();
  assert.deepEqual(calls, [['move', 'signal']]);
  assert.equal(ai.snapshot().results[0].kinds.includes('reversal'), true);

  current = now + 1000;
  const laterMove = { ...updated, positions: { BTCUSDT: { ...position, time: current - 1000 } } };
  ai.consider({ previous: updated, updated: laterMove, events: [moveEvent(current - 1000)] });
  await ai.flush();
  assert.equal(calls.length, 1);

  const laterSignal = {
    ...laterMove,
    positions: { BTCUSDT: { ...position, time: current - 500, signal: { ...position.signal, target: 1 } } }
  };
  ai.consider({
    previous: laterMove, updated: laterSignal,
    events: [signalEvent(current - 500, 1)]
  });
  await ai.flush();
  assert.deepEqual(calls[1], ['signal']);
});

test('无通知渠道时仍可解读，超时、超额和恶意输出只记录失败', async () => {
  const timeoutAi = createAiService({
    config: { enabled: true, provider: 'mock', dailyLimit: 10, timeoutMs: 30, notify: false },
    now: () => now,
    provider: () => new Promise((_, reject) => setTimeout(() => reject(new Error('模型调用超时。')), 5))
  });
  timeoutAi.consider({ previous, updated, events: [moveEvent()] });
  await timeoutAi.flush();
  assert.equal(timeoutAi.snapshot().results[0].status, 'failed');
  assert.match(timeoutAi.snapshot().results[0].reason, /超时/);

  let used = 0;
  const limited = createAiService({
    config: { enabled: true, provider: 'mock', dailyLimit: 1, timeoutMs: 1000, notify: false },
    now: () => now,
    provider: async () => { used += 1; return { summary: '摘要足够长', risk: '风险说明', missing: '无' }; }
  });
  limited.consider({ previous, updated, events: [moveEvent()] });
  await limited.flush();
  const eth = {
    ...updated,
    positions: {
      ...updated.positions,
      ETHUSDT: { ...position, symbol: 'ETHUSDT', changePct: -6 }
    }
  };
  limited.consider({
    previous, updated: eth,
    events: [{ type: 'move', symbol: 'ETHUSDT', time: now - 1000, price: 100, changePct: -6 }]
  });
  await limited.flush();
  assert.equal(used, 1);
  assert.equal(limited.snapshot().results[0].status, 'skipped');

  assert.throws(() => parseModelOutput('{"summary":"<b>x</b>","risk":"风险","missing":""}'), /标记/);
  assert.throws(() => parseModelOutput('{"summary":"摘要","risk":"风险","trade":"买入"}'), /未允许字段/);
});

test('CLI 必须通过本机帮助检查，并在隔离环境解析内外层 JSON', async () => {
  assert.equal(inspectCliHelp(' -p --mode ask --model --trust --output-format json').ok, true);
  assert.equal(inspectCliHelp(' -p --model --output-format json').ok, false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-ai-test-'));
  const good = path.join(__dirname, 'fixtures', 'fake-cursor-cli.js');
  const bad = path.join(__dirname, 'fixtures', 'fake-cursor-cli-incomplete.js');
  fs.chmodSync(good, 0o755);
  fs.chmodSync(bad, 0o755);

  const refused = createCliProvider({ cliPath: bad, model: 'demo-model', timeoutMs: 3000 });
  await assert.rejects(() => refused({
    symbol: 'BTCUSDT', categories: ['move'],
    inputs: [allowedInput(moveEvent(), position, previous, now)]
  }), /缺少安全调用所需参数/);

  const analyze = createCliProvider({ cliPath: good, model: 'demo-model', timeoutMs: 3000 });
  const output = await analyze({
    symbol: 'BTCUSDT', categories: ['move'],
    inputs: [allowedInput(moveEvent(), position, previous, now)]
  });
  assert.equal(output.summary.includes('虚构行情'), true);

  const answer = await analyze(null, { prompt: 'test-chat' });
  assert.match(answer.summary, /虚构行情/);
  assert.throws(() => parseModelOutput('{"summary":{"foo":1},"risk":"test"}'), /文本/);

  const hanging = createCliProvider({ cliPath: good, model: 'hang-model', timeoutMs: 200 });
  await assert.rejects(() => hanging({
    symbol: 'BTCUSDT', categories: ['move'],
    inputs: [allowedInput(moveEvent(), position, previous, now)]
  }), /超时/);

  const malicious = createCliProvider({ cliPath: good, model: 'malicious-model', timeoutMs: 3000 });
  await assert.rejects(() => malicious({
    symbol: 'BTCUSDT', categories: ['move'],
    inputs: [allowedInput(moveEvent(), position, previous, now)]
  }), /未允许字段|标记/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('启动初始信号与真正反向分开标注', () => {
  const jobs = mergeJobs(
    [signalEvent()],
    { positions: {} },
    updated,
    now
  );
  assert.equal(jobs[0].inputs[0].kind, 'initial');
  const reversed = mergeJobs([signalEvent()], previous, updated, now);
  assert.equal(reversed[0].inputs[0].kind, 'reversal');
});
