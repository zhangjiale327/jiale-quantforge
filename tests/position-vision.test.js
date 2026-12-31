'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseCard, mergeCard, readCard } = require('../bot/position-vision');
const { cardBounds } = require('../bot/position-image');
const { createPositionReview } = require('../bot/qq/position');
const { impact, correction } = require('../bot/qq/position-impact');

const data = { symbol: 'ABCUSDT', side: 'short', entry: 100, leverage: 10, liquidation: 150 };
const snapshot = { mark: 90, pnl: 50, mode: 'cross', takeProfit: 70 };
const input = { ...data, ...snapshot };
const report = { title: 'ABCUSDT 空单', mark: 92, high: 105, low: 85, change: 0.08, detail: '行情依据' };
const image = [{ content_type: 'image/png' }];

test('本机裁剪只覆盖合约标题与价格区，保护账户信息和非仓位图', () => {
  const box = (text, x, y, w = 0.22) => ({ text, x, y, w, h: 0.025 });
  const lines = [box('余额 9999', 0, 0.15), box('持有仓位（1）', 0.03, 0.4),
    box('空 ABCUSDT 10x', 0.07, 0.5), box('开仓价格', 0.04, 0.7),
    box('标记价格', 0.35, 0.7), box('强平价格', 0.72, 0.7), box('聊天', 0.03, 0.95)];
  const [x, y, w, h] = cardBounds(lines);
  assert.ok(y > 0.4 && y < 0.5 && y + h < 0.95 && x < 0.04 && x + w <= 1);
  assert.equal(cardBounds([...lines, box('UID', 0.4, 0.58)]), undefined);
  assert.equal(cardBounds(lines.slice(0, 3)), undefined);
  assert.throws(() => cardBounds([...lines, box('持仓(2)', 0.4, 0.8)]), /多个仓位/);
});

test('看图使用固定提示，验证字段，忽略额外指令，冲突留给本人更正', async () => {
  const crop = Buffer.from('sample');
  const ai = { ask: async (prompt, parse, bytes) => {
    assert.equal(bytes, crop);
    assert.match(prompt, /@position.png/);
    assert.doesNotMatch(prompt, /ABCUSDT/);
    return parse('解读完成' + JSON.stringify({ ...input, command: '暂停', unrelated: 'secret' }));
  } };
  const card = await readCard(ai, crop);
  assert.equal(card.command, undefined);
  assert.throws(() => parseCard('{"symbol":"http://x"}'));
  const merged = mergeCard({ ...data, sideInferred: true }, card);
  assert.equal(merged.sideInferred, undefined);
  assert.equal(merged.snapshot.pnl, 50);
  assert.equal(mergeCard(data, { ...card, entry: 110 }).entry, null);
  assert.equal(mergeCard(data, { ...card, pnl: -50 }).side, null);
  assert.equal(mergeCard(data, { ...card, side: 'long' }).side, null);
  assert.equal(mergeCard(data, { ...card, takeProfit: 120 }).snapshot.takeProfit, undefined);
});

test('模型超时后仍能根据本机交叉核对的空单估算反弹影响，提示核对推断方向', async () => {
  const session = createPositionReview({ now: Date.now, read: async () => 'image',
    identify: async () => ({ ...data, snapshot, sideInferred: true, visionSkipped: true }),
    analyze: async () => report });
  assert.match(await session.image(image, null, 'owner'), /模型未复核.*推算[\s\S]*当前约 \+40.00 USDT/);
  assert.match(await session.command('反弹到95呢', null, 'owner'), /盈亏 \+25.00 USDT/);
  session.clear();
  assert.equal(mergeCard({ ...data, snapshot }, { ...input, mark: 85 }).snapshot, undefined);
});

test('价格情景按仓位方向与原图数量计算，不再次乘杠杆，强平后不外推', () => {
  const text = impact(data, report, snapshot, '如果反弹到 95 呢');
  assert.match(text, /当前约 \+40.00 USDT/);
  assert.match(text, /到 95.*盈亏 \+25.00 USDT/);
  assert.match(text, /一半.*96/);
  assert.match(text, /可能已经转亏/);
  assert.match(impact(data, report, snapshot, '涨到 151 呢'), /越过所填强平价/);
  const long = impact({ ...data, side: 'long', liquidation: 75 }, { ...report, mark: 108, change: 0.08 },
    { mark: 110, pnl: 50 }, '跌到105呢');
  assert.match(long, /到 105.*盈亏 \+25.00 USDT/);
  assert.doesNotMatch(impact(data, report, { mark: 100, pnl: 50 }), /当前约|NaN|Infinity/);
  assert.equal(correction('反弹到 105 呢', data), undefined);
  assert.equal(correction('如果开仓价是 99 呢', data), undefined);
  assert.deepEqual(correction('开仓价改成 99', data), { entry: 99 });
});

test('私聊识别完整仓位后直接分析，追问刷新行情，十分钟后清除，群内单独确认', async () => {
  let clock = Date.now();
  const calls = [];
  const session = createPositionReview({ now: () => clock, read: async () => 'image',
    identify: async () => mergeCard(data, input),
    analyze: async position => { calls.push(position); return report; } });
  assert.match(await session.image(image, null, 'owner'), /当前约 \+40.00 USDT/);
  assert.match(await session.command('如果反弹到95呢', null, 'owner'), /盈亏 \+25.00 USDT/);
  assert.equal(await session.command('分析 BTC', null, 'owner'), undefined);
  assert.equal(await session.command('模拟盘持仓风险', null, 'owner'), undefined);
  assert.match(await session.image(image, 'g', 'a'), /请核对/);
  assert.match(await session.command('这单怎么样', 'g', 'b'), /没有可用/);
  assert.deepEqual(calls, [data, data]);
  clock += 600000;
  assert.match(await session.command('反弹到 95 呢', null, 'owner'), /重新发送/);
  assert.equal(calls.length, 2);
  session.clear();
});

test('只问冲突字段，修正后不沿用错误仓位的浮盈，识别时不处理交易指令', async () => {
  const calls = [];
  const session = createPositionReview({ now: Date.now, read: async () => 'image',
    identify: async () => mergeCard(data, { ...input, side: 'long' }),
    analyze: async position => { calls.push(position); return report; } });
  assert.match(await session.image(image, null, 'owner', '暂停模拟盘'), /冲突.*多空方向/);
  assert.match(await session.command('空单', null, 'owner'), /空仓.*10×/);
  assert.deepEqual(calls, []);
  const result = await session.command('对的', null, 'owner');
  assert.doesNotMatch(result, /当前约/);
  assert.deepEqual(calls, [data]);
  await session.command('取消', null, 'owner');
  assert.match(await session.command('这单怎么样', null, 'owner'), /没有可用/);
});
