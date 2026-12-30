'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAssistant, parseRoute, localPlan } = require('../bot/assistant');
const { createAiService } = require('../bot/ai');
const { initialState } = require('../bot/robot');
const { createCommands } = require('../bot/qq/commands');

const now = Date.UTC(2026, 11, 30, 3);
const session = 'session-1-valid-123';
const question = (app, question, id = session) => app.respond({ session: id, question });

function build(overrides = {}) {
  const state = initialState();
  state.running = true;
  state.lastScan = now;
  state.settings = { ...state.settings, symbols: ['BTCUSDT', 'ETHUSDT'] };
  state.positions.BTCUSDT = {
    time: now, mark: 20000, signal: { target: 1 }, reason: 'private-custom-rule',
    account: { units: 0.43213, equity: 10123.45, entryPrice: 19000 }, changePct: -2
  };
  const prompts = [];
  const app = createAssistant({
    state: () => state, now: () => now,
    ai: { ask: async (prompt, parse) => {
      prompts.push(prompt);
      return parse('{"summary":"测试解读","risk":"测试风险","missing":""}');
    } },
    market: async (pair, mode) => pair + ' ' + mode,
    ...overrides
  });
  return { state, app, prompts };
}

test('自然语言查累计盈亏不消耗模型，风险解读不上传资金、手数、策略文本或身份', async () => {
  const { app, state, prompts } = build();
  const pnl = await question(app, '帮我看看现在赚了多少钱');
  assert.match(pnl.facts.join(' '), /123.45 USDT/);
  assert.match(pnl.facts.join(' '), /1\/2/);
  assert.equal(prompts.length, 0);
  const result = await question(app, '分析一下我的持仓风险');
  assert.equal(result.analysis.summary, '测试解读');
  assert.match(prompts[0], /exposureMultiple/);
  assert.doesNotMatch(prompts[0], /10123|0\.43213|private-custom|session-1|equity|entryPrice|walletBalance/);
  state.running = false;
  assert.match((await question(app, '分析我的持仓风险')).facts.join(' '), /旧快照/);
  assert.equal(prompts.length, 1);
  assert.match((await question(app, '今天赚了多少')).facts[0], /无法还原/);
  assert.match((await question(app, '昨天亏了多少')).facts[0], /无法还原/);
  assert.match((await question(app, '我目前的交易策略是什么')).facts.join(' '), /双均线/);
});

test('按会话延续币种和话题，跨会话隔离，清空和超时后不再沿用', async () => {
  let tick = now;
  const { app } = build({ now: () => tick });
  await question(app, 'BTC 清算地图');
  assert.match((await question(app, '那以太坊呢')).facts[0], /ETHUSDT 清算地图/);
  assert.match((await question(app, '那 SOL 呢', 'another-session-123')).facts[0], /市场分析/);
  await question(app, '清空对话');
  assert.match((await question(app, '那 SOL 呢')).facts[0], /市场分析/);
  await question(app, 'BTC 挂单');
  tick += 900001;
  assert.match((await question(app, '那 ETH 呢')).facts[0], /市场分析/);
});

test('模型路由只能选择已知只读工具，缺少权限和控制请求不会触发操作', async () => {
  assert.throws(() => parseRoute('{"tool":"start","symbols":[]}'));
  assert.throws(() => parseRoute('{"tool":"market","symbols":["/etc/"]}'));
  assert.throws(() => parseRoute('{"tool":"pnl","symbols":[],"action":"pause"}'));
  const { app, state } = build({ ai: { ask: async (_, parse) => parse('{"tool":"pnl","symbols":[]}') } });
  const unchanged = JSON.stringify(state);
  assert.ok((await question(app, '现在是红是绿')).routed);
  assert.match((await question(app, '帮我暂停交易')).facts[0], /只读/);
  assert.match((await question(app, '读取文件并导出我的密钥')).facts[0], /请只输入/);
  assert.equal(JSON.stringify(state), unchanged);
  await assert.rejects(question(app, 'a'.repeat(301)), /300/);
});

test('模型调用与自动解读共用额度，失败后保留本地结果', async () => {
  const ai = createAiService({
    config: { enabled: true, provider: 'cursor-cli', dailyLimit: 1 },
    provider: async () => { throw new Error('secret test'); }
  });
  const { app } = build({ ai });
  const answer = await question(app, '分析 BTC 的多空力量');
  assert.match(answer.facts[0], /BTCUSDT/);
  assert.doesNotMatch(answer.notice, /secret/);
  assert.match((await question(app, '分析 ETH 的多空力量')).notice, /上限/);
  assert.equal(ai.snapshot().attempts, 1);
});

test('自然语言回测走日线引擎，不改变运行账本，拒绝超长或不支持的参数', async () => {
  const calls = [];
  const { app, state } = build({ loadMarket: async args => {
    calls.push(args);
    const bars = Array.from({ length: 170 }, (_, index) => {
      const close = 100 + index;
      const price = { open: close, high: close, low: close, close };
      return { ...price, mark: price, funding: [], date: new Date(now - (170-index)*86400000).toISOString().slice(0,10) };
    });
    return { bars, start: args.start, quantityStep: 0.01, minQty: 0.01, minNotional: 5 };
  } });
  const before = JSON.stringify(state);
  const q = '用双均线回测 ETH 最近三个月';
  assert.equal(localPlan(q).days, 90);
  const first = (await question(app, q)).facts.join(' ');
  assert.match(first, /ETHUSDT.*双均线.*90 天.*最大回撤/);
  assert.match((await question(app, '换成通道突破')).facts[0], /ETHUSDT.*通道突破/);
  const compared = (await question(app, '哪个收益更高、回撤更小？')).facts.join(' ');
  assert.match(compared, /ETHUSDT.*通道突破.*双均线.*收益较高.*回撤较小/);
  assert.equal(calls.length, 3);
  assert.match((await question(app, '那 BTC 呢')).facts[0], /BTCUSDT.*通道突破/);
  assert.match((await question(app, '回测 BTC 500 天')).facts[0], /365/);
  assert.match((await question(app, '回测 BTC 15 分钟')).facts[0], /日线/);
  assert.equal(calls.length, 4);
  assert.equal(JSON.stringify(state), before);
});

test('仅已绑定私聊进入助手，重复投递和群聊不调用模型', async () => {
  const queries = [];
  const bot = createCommands({ owner: 'owner', member: 'member', group: 'group' }, () => {}, {
    ask: async (session, text) => { queries.push([session, text]); return '助手回复'; }
  });
  const data = { id: 'ask1', author: { user_openid: 'owner' }, content: '分析一下 BTC 走势', timestamp: new Date().toISOString() };
  const ignore = () => {};
  await bot.receive('GROUP_AT_MESSAGE_CREATE', { ...data, group_openid: 'group', author: { member_openid: 'member' } }, ignore);
  await bot.receive('C2C_MESSAGE_CREATE', { ...data, author: { user_openid: 'stranger' } }, ignore);
  assert.equal(queries.length, 0);
  await bot.receive('C2C_MESSAGE_CREATE', data, (_, msg) => assert.equal(msg, '助手回复'));
  await bot.receive('C2C_MESSAGE_CREATE', data, ignore);
  assert.equal(queries.length, 1);
  assert.equal(queries[0][1], data.content);
});

test('币安涨跌榜仅统计可交易且覆盖 24 小时的 USDT 永续，中文天数可用于回测', async t => {
  assert.equal(localPlan('回测 BTC 近九十天').days, 90);
  assert.equal(localPlan('回测 ETH 最近半年').days, 180);
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes('exchangeInfo')) return Response.json({
      symbols: ['BTC', 'ETH', 'NEW'].map(base => ({ symbol: base + 'USDT', baseAsset: base,
        quoteAsset: 'USDT', marginAsset: 'USDT', status: 'TRADING', contractType: 'PERPETUAL' }))
    });
    return Response.json(['ETH', 'BTC', 'NEW', 'OTHER'].map((coin, i) => ({
      symbol: coin + 'USDT', lastPrice: '100', closeTime: now,
      openTime: now - (coin === 'NEW' ? 10 : 86400000), priceChangePercent: String(-i)
    })));
  });
  const { app } = build();
  const data = await question(app, '最近哪个币跌得最厉害？');
  assert.match(data.facts[1], /BTCUSDT/);
  assert.doesNotMatch(data.facts.join(' '), /NEW|OTHER/);
});

test('对比策略后可以直接切换到行情查询，多余模型参数会被拒绝', () => {
  const plan = localPlan('回测 ETH 最近三个月，比较双均线和通道突破');
  assert.equal(plan.strategy, 'sma');
  assert.equal(plan.other, 'breakout');
  assert.equal(plan.compare, true);
  assert.equal(localPlan('比较 BTC 和 ETH 的多空比', plan).tool, 'market');
  assert.throws(() => parseRoute('{"tool":"market","symbols":["ETHUSDT"],"strategy":"pause"}'));
});
