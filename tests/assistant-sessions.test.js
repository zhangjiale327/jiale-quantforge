'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createAssistant } = require('../bot/assistant');
const { createSessions } = require('../bot/assistant-sessions');
const { createCommands } = require('../bot/qq/commands');

const id = 'browser-fake-session-1';
const other = 'browser-fake-session-2';
const query = (app, question, session = id) => app.respond({ session, question });
function temp(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-context-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, file: path.join(dataDir, 'assistant-sessions.json') };
}
const build = (dataDir, options = {}) => createAssistant({
  dataDir, market: async (pair, mode) => pair + ' ' + mode + ' 临时报价 12345',
  markets: async () => [], ai: { ask: assert.fail }, ...options
});

test('重启后恢复话题和币种，重新查询行情，清空仅删除对应会话', async t => {
  const { dataDir, file } = temp(t);
  let app = build(dataDir);
  await query(app, 'BTC 清算地图');
  await query(app, 'SOL 挂单', other);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  assert.deepEqual(fs.readdirSync(dataDir), ['assistant-sessions.json']);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /browser-fake|临时报价|12345/);
  app = build(dataDir, { market: async (pair, mode) => pair + ' ' + mode + ' 新报价' });
  assert.equal(app.history(id).turns[0].question, 'BTC 清算地图');
  assert.match(app.history(id).turns[0].summary, /已查询 BTCUSDT/);
  assert.equal((await query(app, '那 ETH 呢')).facts[0], 'ETHUSDT 清算地图 新报价');
  assert.equal((await query(app, '那 ETH 呢', other)).facts[0], 'ETHUSDT 挂单 新报价');
  await query(app, '清空对话');
  app = build(dataDir);
  assert.equal(app.history(id).turns.length, 0);
  assert.equal(app.history(other).turns.length, 2);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /清算地图/);
  assert.throws(() => app.history('../paper'), /编号无效/);
});

test('重启后概念追问保留上一轮模型摘要，拒绝保存被拦截的凭证和交易请求', async t => {
  const { dataDir, file } = temp(t);
  const prompts = [];
  const ai = { ask: async (prompt, parse) => {
    prompts.push(JSON.parse(prompt.split('\n').at(-1)));
    return parse(JSON.stringify({ tool: 'explain', answer: { summary: '滑点是成交价和预期价格的差异', risk: '考虑成本', missing: '' } }));
  } };
  const app = build(dataDir, { ai });
  await query(app, '什么是滑点');
  await query(app, '我的密码是 fake_password');
  await query(app, '直接帮我买入 BTC');
  const restarted = build(dataDir, { ai });
  assert.equal(restarted.history(id).turns.length, 1);
  assert.equal(prompts.length, 1);
  await query(restarted, '如何理解这种差异');
  assert.equal(prompts[1].last, '什么是滑点');
  assert.match(prompts[1].reply, /成交价和预期/);
  assert.equal(prompts[1].history.length, 1);
  assert.equal(prompts[1].history[0].question, '什么是滑点');
  assert.match(prompts[1].history[0].reply, /成交价和预期/);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /fake_password|直接帮我/);
});

test('按最后一次有效提问计算闲置时间，读取历史不续期，重启后清理过期内容', async t => {
  const { dataDir, file } = temp(t);
  let time = Date.now();
  const now = () => time;
  const app = build(dataDir, { now });
  await query(app, 'SOL 挂单');
  time += 1440 * 60000 - 1;
  assert.equal(app.history(id).turns.length, 1);
  assert.equal(app.history(id).ttlMinutes, 1440);
  assert.equal(app.history(id).maxTurns, 24);
  time++;
  assert.deepEqual(build(dataDir, { now }).history(id).turns, []);
  assert.equal(JSON.parse(fs.readFileSync(file)).entries.length, 0);
  const short = build(dataDir, { now, ttlMinutes: '15' });
  await query(short, 'ETH 清算地图');
  time += 899999;
  assert.equal(short.history(id).turns.length, 1);
  time++;
  short.prune();
  assert.equal(JSON.parse(fs.readFileSync(file)).entries.length, 0);
});

test('会话和摘要数量有上限，读取不暴露内部对象，无效记录不会恢复', t => {
  const { dataDir, file } = temp(t);
  const memory = createSessions();
  const plan = { tool: 'liquidation', symbols: ['BTCUSDT'] };
  for (let i = 0; i < 101; i++) memory.remember(id + i, plan, 'q' + i, {});
  assert.equal(memory.get(id + '0'), null);
  for (let i = 0; i < 26; i++) memory.remember(id, plan, 'q' + i, {});
  const turns = memory.history(id).turns;
  assert.equal(turns.length, 24);
  assert.equal(turns[0].question, 'q2');
  turns[23].question = '外部修改';
  assert.equal(memory.get(id).last, 'q25');
  assert.equal(memory.get(id).history.length, 24);
  assert.equal(memory.get(id).history[0].question, 'q2');
  const store = createSessions({ dataDir });
  store.remember(id, plan, 'BTC 清算地图', {});
  const saved = JSON.parse(fs.readFileSync(file));
  saved.entries[0][1].plan.tool = 'pause';
  fs.writeFileSync(file, JSON.stringify(saved));
  assert.equal(createSessions({ dataDir }).get(id), null);
});

test('保存失败时仍可使用本机查询，明确提示磁盘状态，不误报清空成功', async t => {
  const { file } = temp(t);
  fs.writeFileSync(file, 'blocked');
  const app = build(file);
  const result = await query(app, 'BTC 清算地图');
  assert.match(result.facts[0], /清算地图/);
  assert.match(result.notice, /磁盘/);
  assert.match((await query(app, '清空对话')).facts[0], /清理失败/);
  assert.equal(app.history(id).turns.length, 0);
});

test('QQ 重连使用相同会话，不同机器人及用户隔离且不传递真实 QQ 标识', async t => {
  const { dataDir, file } = temp(t);
  const sessions = [];
  async function send(owner, appId, text) {
    const assistant = build(dataDir);
    const command = createCommands({ owner, appId, appSecret: 'fake-binding-secret' }, assert.fail, {
      ask: async (session, question) => {
        sessions.push(session);
        return (await assistant.respond({ session, question })).facts[0];
      }
    });
    let result;
    await command.receive('C2C_MESSAGE_CREATE', {
      id: 'id', content: text, timestamp: new Date().toISOString(), author: { user_openid: owner }
    }, (_, message) => { result = message; });
    command.stop();
    return result;
  }
  await send('test_owner', '1000', '帮我看 BTC 清算地图');
  assert.match(await send('test_owner', '1000', '那 ETH 呢'), /ETHUSDT 清算地图/);
  await send('test_other', '1000', '那 ETH 呢');
  await send('test_owner', '2000', '那 ETH 呢');
  assert.equal(sessions.length, 4);
  assert.equal(sessions[0], sessions[1]);
  assert.equal(new Set(sessions).size, 3);
  assert.doesNotMatch(JSON.stringify(sessions) + fs.readFileSync(file, 'utf8'), /test_owner|test_other|fake-binding-secret/);
});
