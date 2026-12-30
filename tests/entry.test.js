'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calculateEntry, loadInputs } = require('../bot/entry');
const { createQuery } = require('../bot/qq/market');
const { createAssistant } = require('../bot/assistant');
const { createCommands } = require('../bot/qq/commands');

const hour = 3600000;
const until = Date.UTC(2026, 11, 30, 6);
const now = until + 16 * 60000;
const session = 'entry-session-12345';

function candles(direction = 1) {
  const rows = Array.from({ length: 60 }, (_, i) => {
    const start = until - (60 - i) * hour;
    const close = 100 + direction * i;
    return [start, close, close + 2, close - 2, close, 50, start + hour - 1];
  });
  return { tickSize: '0.100', rows };
}

function market(pair = 'BTCUSDT', mark = 159, buy = 60) {
  return { pair, price: { mark, funding: 0.0001, time: now }, flow: [{ buy, sell: 100 - buy, time: now - 300000 }] };
}

test('按最小报价单位计算多空区间，止损在外侧，按最不利入场价计算目标', () => {
  const long = calculateEntry(market(), candles(), now);
  assert.equal(long.side, 'long');
  assert.match(long.title, /做多参考.*等待回踩/);
  assert.match(long.detail, /148\.7–150\.3.*中心价 149\.5/);
  assert.match(long.detail, /失效价 145\.5.*参考目标 159\.9/);
  assert.equal(long.expiresAt, now + 600000);
  const short = calculateEntry(market('ETHUSDT', 41, 40), candles(-1), now);
  assert.equal(short.side, 'short');
  assert.match(short.title, /做空参考.*等待反弹/);
  assert.match(short.detail, /49\.7–51\.3.*中心价 50\.5/);
  assert.match(short.detail, /失效价 54\.5.*参考目标 40\.1/);
  assert.match(short.detail, /主动卖出占比超过 50%/);
  const zone = buy => calculateEntry(market('BTCUSDT', 149.5, buy), candles(), now);
  assert.match(zone(50).title, /等待主动成交确认/);
  assert.match(zone(51).title, /满足条件/);
});

test('均线尚未转向时显式标注反转，确认阈值更高', () => {
  const inputs = candles(-1);
  inputs.rows.at(-1).splice(1, 4, 41, 82, 40, 80);
  const result = calculateEntry(market('BTCUSDT', 80), inputs, now);
  assert.match(result.title, /做多参考.*反转待确认/);
  assert.match(result.detail, /主动买入占比超过 55%/);
});

test('拒绝未收盘或缺失的小时线、旧报价、逆势成交、失效区间和过粗的报价单位', () => {
  const broken = candles();
  broken.rows.at(-1)[6] += hour;
  for (const [data, inputs] of [
    [market(), broken], [market(), null], [market(), candles(0)],
    [market(), { ...candles(), tickSize: '1' }],
    [market(), { ...candles(), tickSize: undefined }],
    [market('BTCUSDT', 159, 25), candles()], [market('BTCUSDT', 144), candles()],
    [{ ...market(), flow: [] }, candles()],
    [{ ...market(), flow: [{ time: now - hour, buy: 80, sell: 20 }] }, candles()],
    [{ ...market(), price: { mark: 160, time: now - 90001 } }, candles()]
  ]) {
    const result = calculateEntry(data, inputs, now);
    assert.equal(result.side, 'wait');
    assert.doesNotMatch(result.detail, /参考入场|参考目标|NaN|Infinity/);
  }
});

test('只请求闭合的小时线，按币安正在交易的永续合约价格过滤器读精度', async t => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url);
    if (url.pathname.endsWith('exchangeInfo')) return Response.json({ symbols: [{
      symbol: 'BTCUSDT', quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING',
      contractType: 'PERPETUAL', filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.10' }]
    }] });
    return Response.json(candles().rows);
  });
  const input = await loadInputs('BTCUSDT', now);
  assert.equal(input.tickSize, '0.10');
  const url = urls.find(item => item.pathname.endsWith('klines'));
  assert.equal(url.searchParams.get('symbol'), 'BTCUSDT');
  assert.equal(url.searchParams.get('interval'), '1h');
  assert.equal(url.searchParams.get('endTime'), String(until - 1));
  assert.equal(url.searchParams.get('limit'), '60');
});

function app(ask, clock = () => now) {
  const query = createQuery({ binance: async pair => market(pair) }, clock, async () => candles());
  const assistant = createAssistant({ market: query, now: clock, ai: { ask },
    state: () => { throw new Error('市场分析不应读取账本'); } });
  return question => assistant.respond({ session, question });
}

test('助手与 QQ 共用本机参考，模型不能覆盖方向或报价，关掉模型仍可追问', async t => {
  let prompt;
  const ask = app(async (input, parse) => {
    prompt = input;
    return parse('{"summary":"立刻开空 1000","risk":"风险","missing":""}');
  });
  const answer = await ask('帮我分析 BTC 开多还是开空，给我开单位置');
  assert.match(prompt, /参考入场 148\.7–150\.3/);
  assert.equal(answer.analysis, undefined);
  assert.equal(answer.setups[0].side, 'long');
  assert.equal((await ask('开单方向呢')).setups[0].pair, 'BTCUSDT');
  assert.match((await ask('直接帮我开多 BTC')).facts[0], /只读/);
  assert.equal((await ask('那 ETH 呢')).setups[0].pair, 'ETHUSDT');
  const offline = app(async () => { throw new Error('模型离线'); });
  const result = await offline('分析 BTC');
  assert.match(result.notice, /模型离线/);
  assert.deepEqual(result.setups, answer.setups);
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'http://127.0.0.1:8768/api/assistant');
    return Response.json(result);
  });
  const bot = createCommands({ owner: 'owner' }, () => {});
  let reply;
  await bot.receive('C2C_MESSAGE_CREATE', { author: { user_openid: 'owner' }, content: '分析 BTC',
    id: 'entry', timestamp: new Date().toISOString() }, (_, text) => { reply = text; });
  assert.match(reply, /^BTCUSDT · 做多参考.*\n参考入场 148\.7–150\.3/);
});

test('模型响应过晚时隐藏已过期的价位，固定指令不需要模型', async () => {
  let time = now;
  const ask = app(async () => {
    time += 610000;
    return { summary: '快照', risk: '风险', missing: '' };
  }, () => time);
  const result = await ask('分析 BTC');
  assert.equal(result.setups[0].side, 'wait');
  assert.equal(result.analysis, undefined);
  assert.doesNotMatch(JSON.stringify(result), /148\.7/);
  const query = createQuery({ binance: async pair => market(pair) }, () => now, async () => candles());
  assert.match(await query('BTC', '市场分析'), /做多参考/);
  assert.doesNotMatch(await query('BTC', '多空比'), /参考入场/);
});

test('分析清算或巨鲸时保留钱包样本，并单独附上币安合约参考', async () => {
  const query = createQuery({
    binance: async pair => market(pair),
    sample: async () => ({ wallets: [], total: 1, positions: [], time: now })
  }, () => now, async () => candles());
  const assistant = createAssistant({ market: query, now: () => now,
    ai: { ask: async () => ({ summary: '行情说明', risk: '风险说明', missing: '' }) } });
  const result = await assistant.respond({ session, question: '结合 ETH 巨鲸分析，哪里进场？' });
  assert.match(result.facts[0], /Hyperliquid 样本.*\n钱包查询失败.*\nETHUSDT · 币安永续/);
  assert.equal(result.setups[0].pair, 'ETHUSDT');
  assert.equal(result.analysis.summary, '行情说明');
});
