'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCommands } = require('../bot/qq/commands');
const { createPositionReview } = require('../bot/qq/position');
const { interpret, priceInput, followUp } = require('../bot/qq/position-question');
const { classify } = require('../bot/position-intent');
const { analyze } = require('../bot/position-review');

const end = Date.UTC(2026, 5, 4, 1);
const time = end + 20000;
const short = { symbol: 'ABCUSDT', side: 'short', entry: 0.15, leverage: 20, liquidation: 0.3 };
const long = { ...short, side: 'long', entry: 0.10, liquidation: 0.05 };
function quote(data, mark = 0.125) {
  const bars = base => Array.from({ length: 30 }, (_, i) => ({
    close: i === 29 ? 0.125 : base, high: 0.14, low: 0.122, volume: 100, buy: 49
  }));
  return analyze(data, { symbol: data.symbol, end, time, mark, funding: -0.005,
    frames: { '5m': bars(0.13), '1h': bars(0.123), '4h': bars(0.124) } }, time);
}

test('群聊确认后分别回答平仓、具体止盈全平和省略追问，刷新行情且不执行操作', async () => {
  let id = 0, mark = 0.125;
  const actions = [], calls = [];
  const cmd = createCommands({ group: 'group', appId: 'bot' }, () => actions.push('save'), {
    thinkMs: 0, now: () => time, robot: async () => actions.push('robot'), ask: async () => actions.push('chat'),
    positionOptions: {
      read: async () => Buffer.alloc(0), identify: async () => short,
      classify: async () => actions.push('classify'),
      analyze: async data => { calls.push(data); return quote(data, mark); }
    }
  });
  async function send(text, picture = false) {
    let answer;
    await cmd.receive('GROUP_AT_MESSAGE_CREATE', { id: String(++id), timestamp: new Date(time).toISOString(),
      group_openid: 'group', author: { member_openid: 'member' }, content: '<@bot> ' + text,
      attachments: picture ? [{ content_type: 'image/png' }] : [] }, (_, value) => { answer = value; });
    return answer;
  }
  assert.match(await send('分析仓位', true), /核对仓位/);
  assert.match(await send('确认分析'), /5 分钟支撑 \/ 阻力/);
  const exit = await send('我应该平仓还是怎么');
  assert.match(exit, /先兑现一部分.*全平/);
  assert.match(exit, /1 小时偏多.*0.14/);
  const tp = await send('止盈设在0.12可以吗 全部平仓 做？');
  assert.match(tp, /0\.12 全平.*偏进取/);
  assert.match(tp, /跌破.*支撑 0\.122/);
  assert.match(tp, /下跌 4\.00%.*\+20\.00%.*3\.33 个百分点/);
  assert.match(tp, /空头需支付资金费/);
  for (const text of [exit, tp]) {
    assert.doesNotMatch(text, /5 分钟支撑 \/ 阻力|10 分钟内可追问|NaN|Infinity/);
    assert.match(text, /北京时间.*到期[\s\S]*未下单/);
  }
  assert.match(await send('为什么'), /回吐 .*浮盈的一半/);
  assert.match(await send('那0.121呢'), /0\.121 全平/);
  mark = 0.124;
  assert.match(await send('现在呢'), /0.125 → 0.124.*0.121/);
  assert.deepEqual(actions, []);
  assert.deepEqual(calls, Array(6).fill(short));
  cmd.stop();
});

function sessionFor(data, analyze = quote) {
  const session = createPositionReview({ now: () => time, analyze: d => analyze(d) });
  return async function command(question) {
    if (question === 'start') {
      await session.command('仓位 ABC ' + (data.side === 'long' ? '多 ' : '空 ') + data.entry + ' 20x 强平 ' + data.liquidation, null, 'a');
      return session.command('确认分析', null, 'a');
    }
    return session.command(question, null, 'a');
  };
}

test('多空止盈止损区分已达到、方向错误、越过强平和防守价，价差不乘杠杆', async () => {
  const ask = sessionFor(long);
  await ask('start');
  assert.match(await ask('止盈挂0.145'), /突破.*阻力 0.14[\s\S]*\+45.00%/);
  assert.match(await ask('止损设在0.12'), /保护浮盈.*先越过.*0.122/);
  assert.match(await ask('止盈设在0.121'), /触发条件已满足/);
  assert.match(await ask('止盈到0.09'), /无法盈利/);
  assert.match(await ask('止损0.13呢'), /方向不对/);
  const beyond = await ask('如果跌到0.05呢');
  assert.match(beyond, /越过所填强平价/);
  assert.doesNotMatch(beyond, /成交，方向价差/);
  const other = sessionFor(short);
  await other('start');
  assert.match(await other('0.12全平可以吗'), /0.12 全平.*偏进取/);
  assert.match(await other('止盈设在0.13行吗'), /已满足/);
  assert.match(await other('止损0.135'), /保护浮盈/);
  assert.match(await other('现在赚多少'), /无法换算/);
  assert.match(await other('强平风险呢'), /距所填强平价 0.3/);
});

test('避免把杠杆、仓位比例、时间和多组数字当作唯一报价或更正', async () => {
  const ask = sessionFor(short);
  await ask('start');
  for (const question of ['止盈 10%', '止损 20倍', '止盈 0.12 止损 0.13', '止盈 0,12', '止损-1', '止盈0', '止盈0.11或0.12']) {
    assert.match(await ask(question), /一个具体价格/, question);
  }
  assert.equal(priceInput('20倍，5 分钟后 0.12 止盈 50%').level, 0.12);
  assert.equal(priceInput('平 2 成').level, undefined);
  assert.equal(priceInput('已经浮盈 100 USDT，应该平仓吗').level, undefined);
  assert.match(await ask('20倍止盈0.12平50%'), /标记价 0.125 还需下跌 4.00%/);
  assert.match(await ask('要不要平50%'), /先兑现一部分/);
  assert.match(await ask('现在呢'), /判断未变/);
  assert.equal(await ask('BTC 挂单'), undefined);
  assert.match(await ask('ETH 止盈0.1行吗'), /合约与已核对的仓位不一致/);
  for (const q of ['暂停模拟盘', '确认 11111111', '回测 ETH', '清空对话', '策略', '持仓']) assert.equal(followUp(q), false);
});

test('模型只分类脱敏文本，非法返回、超时和拒绝调用时保留本机处理', async () => {
  let input;
  const ai = { ask: async (prompt, parse, image, options) => {
    input = { prompt, image, options };
    return parse('{"intent":"exit"}');
  } };
  assert.equal(await classify(ai, '这单 XYZUSDT 20× 0.1200 要不要先撤'), 'exit');
  assert.doesNotMatch(input.prompt, /XYZ|20|0\.1200/);
  assert.equal(input.options.classification, true);
  assert.equal(input.image, undefined);
  assert.equal(await classify({ ask: assert.fail }, '我的密钥'), 'unknown');
  await assert.rejects(classify({ ask: (_, parse) => parse('{"intent":"stop","level":99}') }, '这笔怎么办'), /无效/);
  const model = async () => 'stop';
  assert.equal((await interpret('这单怎么保护利润', null, model)).intent, 'stop');
  for (const classify of [async () => { throw new Error('超时'); }, async () => 'open', async () => 'unknown']) {
    assert.equal((await interpret('这单该不该先撤', null, classify)).intent, 'exit');
  }
});

test('清空、过期和更正后不再引用上次目标，行情失效时不沿用前一次报价', async () => {
  let clock = time, stale = false;
  const session = createPositionReview({ now: () => clock,
    analyze: async data => ({ ...quote(data), expiresAt: stale ? clock : clock + 90000 }) });
  const ask = (q, user = 'a') => session.command(q, 'g', user);
  await ask('仓位 ABC 空 0.15 20x 强平 0.3');
  await ask('确认分析');
  await ask('止盈 0.12 全平');
  assert.match(await ask('止盈 0.12 全平', 'b'), /没有可用/);
  stale = true;
  assert.match(await ask('那0.121呢'), /行情已过期/);
  stale = false;
  await ask('开仓价改成0.16');
  await ask('确认分析');
  assert.doesNotMatch(await ask('那0.121呢'), /全平/);
  clock += 590000;
  await ask('止盈设在0.12');
  clock += 10000;
  assert.match(await ask('止盈设在0.12'), /重新发送/);
  await ask('仓位 ABC 空 0.15');
  await ask('确认分析');
  await ask('清空对话');
  assert.match(await ask('我应该平仓还是怎么'), /重新发送/);
});

test('强平告警优于目标收益，不能等到目标再处理', async () => {
  const ask = sessionFor({ ...short, liquidation: 0.127 });
  await ask('start');
  const answer = await ask('止盈挂0.12全平');
  assert.match(answer, /强平价不超过 3%.*[\s\S]*别等目标价/);
  assert.doesNotMatch(answer, /可先兑现|分批退出/);
});

const plan = '我想把止盈设置在0.12然后全部平仓可以吗';
function conversation() {
  let clock = time, id = 0;
  const calls = [];
  const commands = createCommands({ group: 'g', owner: 'owner', appId: 'bot' }, assert.fail, {
    thinkMs: 0, now: () => clock,
    ask: async () => { calls.push('chat'); return '做多参考'; },
    robot: async () => calls.push('robot'),
    positionOptions: {
      read: async () => Buffer.alloc(0), identify: async () => short,
      analyze: async data => {
        calls.push(data.symbol);
        return { ...quote(data), time: clock, expiresAt: clock + 90000 };
      }
    }
  });
  async function send(text, { sender = 'a', dm = false, ...fields } = {}) {
    let reply;
    const type = dm ? 'C2C_MESSAGE_CREATE' : 'GROUP_AT_MESSAGE_CREATE';
    await commands.receive(type, { id: String(++id), timestamp: new Date(clock).toISOString(), group_openid: dm ? undefined : 'g',
      author: dm ? { user_openid: 'owner' } : { member_openid: sender }, content: '<@bot>' + text, ...fields },
    (_, value) => { reply = value; });
    return reply;
  }
  return { send, calls, advance: ms => { clock += ms; }, stop: commands.stop };
}

test('重启或超时后，带前缀的止盈全平不会转到开仓推荐，补图确认后继续原问题', async () => {
  const { send, calls, advance, stop } = conversation();
  for (let i = 0; i < 2; i++) {
    assert.match(await send(plan), /0\.12 止盈并全部平仓[\s\S]*没有可用[\s\S]*2 分钟/);
    assert.match(await send('分析仓位', { attachments: [{ content_type: 'image/png' }] }), /待评估「0\.12 止盈并全部平仓」/);
    assert.match(await send('确认分析'), /ABCUSDT 空单[\s\S]*0\.12 全平[\s\S]*支撑 0\.122[\s\S]*未下单/);
    advance(600001);
  }
  assert.deepEqual(calls, ['ABCUSDT', 'ABCUSDT']);
  stop();
});

test('引用回复只使用同群本人的仓位，待评估目标不会串到同群其他人或私聊', async () => {
  const { send, calls, stop } = conversation();
  const quoteEvent = { message_reference: { message_id: 'quoted' }, message_type: 104 };
  await send(plan);
  for (const opts of [{ sender: 'b' }, { dm: true }]) {
    assert.doesNotMatch(await send('仓位 ABC 空 0.15', opts), /待评估/);
    assert.match(await send('确认分析', opts), /支撑 \/ 阻力/);
  }
  assert.match(await send('仓位 ABC 空 0.15 20x 强平 0.3'), /0\.12 止盈/);
  assert.match(await send('确认分析'), /0\.12 全平/);
  assert.match(await send(plan, quoteEvent), /0\.12 全平/);
  assert.match(await send(plan, { ...quoteEvent, sender: 'c' }), /没有可用/);
  assert.equal(await send('暂停模拟盘', quoteEvent), undefined);
  assert.deepEqual(calls, Array(4).fill('ABCUSDT'));
  stop();
});

test('待评估目标受时效、取消及合约约束，确认前可补目标，也可随仓位一次填写', async () => {
  const { send, calls, advance, stop } = conversation();
  await send(plan);
  advance(120001);
  assert.doesNotMatch(await send('仓位 ABC 空 0.15'), /待评估/);
  assert.match(await send(plan), /待评估.*确认分析/);
  assert.match(await send('确认分析'), /0\.12 全平/);
  assert.match(await send('我想把 ETH 止盈设在 0.12 全平'), /不一致/);
  await send('取消');
  await send('ETH 止盈0.12全平');
  assert.match(await send('仓位 ABC 空 0.15'), /其他合约，已清除/);
  await send('取消');
  await send(plan);
  await send('取消');
  assert.doesNotMatch(await send('仓位 ABC 空 0.15'), /待评估/);
  assert.match(await send('仓位 ABC 空 0.15 20x 强平 0.3 止盈 0.12 全平'), /待评估.*0\.12/);
  assert.match(await send('确认分析'), /0\.12 全平/);
  assert.deepEqual(calls, ['ABCUSDT', 'ABCUSDT']);
  stop();
});

test('带图提问在群内仍需确认，普通行情和概念问题没有被仓位逻辑拦截', async () => {
  const { send, calls, stop } = conversation();
  assert.match(await send(plan, { attachments: [{ content_type: 'image/png' }] }), /待评估.*0\.12[\s\S]*确认分析/);
  assert.deepEqual(calls, []);
  assert.match(await send('确认分析'), /0\.12 全平/);
  await send('取消');
  for (const q of ['分析 BTC', '什么是止盈平仓', 'BTC 未平仓量', '模拟盘什么时候平仓', '给我 BTC 入场和止盈止损价位']) {
    assert.equal(await send(q), '做多参考', q);
  }
  assert.deepEqual(calls, ['ABCUSDT', ...Array(5).fill('chat')]);
  stop();
});
