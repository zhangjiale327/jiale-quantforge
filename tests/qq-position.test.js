'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCommands } = require('../bot/qq/commands');
const { createPositionReview } = require('../bot/qq/position');
const { chartSummary } = require('../bot/position-review');
const { parsePosition } = require('../bot/position-image');

const prompt = '帮我分析一下上图中我的仓位现在应该如何操作';
const photo = { attachments: [{ content_type: 'image/jpeg', url: 'https://gchat.qpic.cn/first' }], message_type: 7 };
const passive = { ...photo, type: 'GROUP_MESSAGE_CREATE' };
const input = { symbol: 'ETHUSDT', side: 'short', entry: 3500, leverage: null, liquidation: null };

function fixture(data = input) {
  const calls = [];
  let time = Date.now(), id = 0;
  const cmd = createCommands({ owner: 'owner', group: 'g', member: 'm', appId: 'bot' }, () => {}, {
    now: () => time, thinkMs: 0, ask: async () => calls.push('model'), robot: async () => calls.push('robot'),
    positionOptions: {
      read: async file => { calls.push(file.url); return Buffer.alloc(1); },
      identify: async () => data,
      analyze: async value => { calls.push(value); return { title: '已分析', detail: value.symbol }; },
      chart: async symbol => { calls.push('chart ' + symbol); return '5 分钟支撑 / 阻力'; }
    }
  });
  async function send(content, { type = 'GROUP_AT_MESSAGE_CREATE', group = 'g', ...rest } = {}) {
    const dm = type === 'C2C_MESSAGE_CREATE';
    const event = { id: String(++id), content, timestamp: new Date(time).toISOString(),
      group_openid: dm ? undefined : group, author: dm ? { user_openid: 'owner' } : { member_openid: 'm' }, ...rest };
    let answer;
    await cmd.receive(type, event, (_, text) => { answer = text; });
    return answer;
  }
  return { send, calls, expire() { time += 120000; } };
}

test('先发图再 @ 分析上图，收到明确请求才读图，仅原群本人可确认一次', async () => {
  const { send, calls } = fixture();
  assert.equal(await send(undefined, passive), undefined);
  assert.deepEqual(calls, []);
  assert.equal(await send(prompt, { type: 'GROUP_MESSAGE_CREATE' }), undefined);
  assert.equal(await send(prompt, { group: 'other' }), undefined);
  assert.match(await send('<@bot> ' + prompt), /核对仓位[\s\S]*ETHUSDT[\s\S]*本群公开/);
  assert.match(await send('确认分析', { type: 'C2C_MESSAGE_CREATE' }), /没有待确认/);
  assert.deepEqual(calls, [photo.attachments[0].url]);
  assert.match(await send('确认分析'), /已分析/);
  assert.match(await send('确认分析'), /没有待确认/);
  assert.deepEqual(calls, [photo.attachments[0].url, input]);
});

test('群内 @ 附图直接识别，全量与 @ 重复投递时只读一次，图片附言不触发交易', async () => {
  const { send, calls } = fixture();
  await send(undefined, { ...passive, id: 'same' });
  assert.match(await send('暂停模拟盘', { ...photo, id: 'same' }), /核对仓位/);
  assert.equal(await send('暂停模拟盘', { ...photo, id: 'same' }), undefined);
  assert.match(await send('确认分析'), /已分析/);
  assert.deepEqual(calls, [photo.attachments[0].url, input]);
  assert.match(await send('<@bot> 分析仓位', { ...passive, mentions: [{ is_you: true }] }), /核对仓位/);
  await send('取消');
  assert.match(await send('确认分析'), /过期/);
});

test('没有上图、图片已过期、引用非本人上一张图或换群时提示重发，不把问题交给模型', async () => {
  const { send, calls, expire } = fixture();
  assert.match(await send(prompt), /没收到.*\n.*一起发出/);
  await send(undefined, { ...passive, id: 'img' });
  assert.match(await send(prompt, { message_reference: { message_id: 'other' } }), /没收到/);
  expire();
  assert.match(await send(prompt), /没收到/);
  assert.equal(await send('', { ...photo, group: 'other' }), undefined);
  assert.match(await send('帮我看看这张图'), /没收到/);
  assert.deepEqual(calls, []);
});

test('同群成员独立，更新图片、手填、取消和清空互不影响', async () => {
  const effects = [];
  const session = createPositionReview({ now: Date.now,
    read: async item => { effects.push(item.url); return Buffer.alloc(1); }, identify: async () => input,
    analyze: async data => { effects.push(data.symbol); return { title: '完成', detail: data.symbol }; } });
  const event = { ...photo, id: '1', timestamp: new Date().toISOString() };
  session.remember('g', 'a', event);
  assert.match(await session.command(prompt, 'g', 'b'), /没收到/);
  await session.command('仓位 BTC 多 65000', 'g', 'b');
  await session.command(prompt, 'g', 'a');
  await session.command('清空对话', 'g', 'a');
  assert.match(await session.command('确认分析', 'g', 'a'), /过期/);
  assert.match(await session.command('确认分析', 'g', 'b'), /BTCUSDT/);
  assert.deepEqual(effects, [photo.attachments[0].url, 'BTCUSDT']);
  session.remember('g', 'a', event);
  session.clear();
  assert.match(await session.command(prompt, 'g', 'a'), /没收到/);
});

test('K 线截图仅推断成交量标签中的合约，止盈价、当前价及盈亏不作为开仓信息', async () => {
  const partial = parsePosition([{ text: '市价止盈 全部 盈亏 +364.78 0.1000' },
    { text: 'VOL（PROVE）：4.73M VOL（USDT）：651K MA（5）：44.8M' }]);
  assert.deepEqual(partial, { symbol: 'PROVEUSDT', side: '', entry: null, leverage: null, liquidation: null });
  assert.equal(parsePosition([{ text: 'VOL(ETH) VOL(USDC)' }]).symbol, '');
  const { send, calls } = fixture(partial);
  await send(undefined, passive);
  assert.match(await send(prompt), /PROVEUSDT[\s\S]*支撑[\s\S]*缺少多空方向、开仓均价/);
  assert.match(await send('确认分析'), /没有待确认/);
  assert.deepEqual(calls, [photo.attachments[0].url, 'chart PROVEUSDT']);
});

test('图表行情复用已收盘数据校验，报价过期时不输出价位', async () => {
  const end = Date.UTC(2026, 11, 31, 2), time = end + 10000;
  const bars = Array.from({ length: 30 }, (_, i) => ({ close: i + 2, low: i + 1, high: i + 3, volume: 1, buy: 0.5 }));
  const load = async symbol => ({ symbol, time, mark: 31, end, frames: { '5m': bars, '1h': bars, '4h': bars } });
  assert.match(await chartSummary('ETHUSDT', { load, now: () => time }), /支撑 \/ 阻力 18 \/ 31/);
  await assert.rejects(chartSummary('ETHUSDT', { load, now: () => time + 90000 }), /过期/);
});
