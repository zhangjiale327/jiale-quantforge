'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createCommands, paper } = require('../bot/qq/commands');
const { connect } = require('../bot/qq/gateway');
const { createBridge, createServer } = require('../bot/qq/server');
const { initialState } = require('../bot/robot');

const dm = 'C2C_MESSAGE_CREATE';
const at = 'GROUP_AT_MESSAGE_CREATE';

function fixture(binding = { owner: 'owner' }) {
  let time = Date.now(), index = 0;
  const state = initialState();
  state.running = true;
  state.lastScan = time;
  state.positions.BTCUSDT = { account: { equity: 10012, units: -1 }, price: 123, changePct: 2.5 };
  const calls = [], saved = [];
  const commands = createCommands(binding, item => saved.push(item), {
    now: () => time, code: () => '12345678',
    robot: async (action, settings) => {
      calls.push({ action, settings });
      if (action) state.running = action === '/start';
      return state;
    }
  });
  async function send(content, options = {}) {
    const { group, sender = 'owner', type = group ? at : dm, ...overrides } = options;
    const event = {
      content, id: 'id-' + index++, timestamp: new Date(time).toISOString(), group_openid: group,
      author: group ? { member_openid: sender } : { user_openid: sender }, ...overrides
    };
    let result;
    await commands.receive(type, event, (_, text) => { result = text; });
    return result;
  }
  return { send, commands, calls, saved, state, expire() { time += 121000; } };
}

test('QQ 只处理本人的新文本，重复、未@的群全量、非授权和过期消息无回复', async () => {
  const { send, calls } = fixture();
  for (const options of [{ sender: 'outsider' }, { group: 'group' }, { type: 'GROUP_MESSAGE_CREATE' },
    { type: 'GROUP_MESSAGE_CREATE', group: 'group', mentions: [{ is_you: false }] },
    { author: { user_openid: 'owner', bot: true } }, { message_type: 104 }, { timestamp: '2020-01-01' },
    { timestamp: undefined }, { author: {} }]) assert.equal(await send('状态', options), undefined);
  assert.equal(calls.length, 0);
  assert.match(await send('/状态 ', { id: 'same' }), /运行中/);
  assert.equal(await send('状态', { id: 'same' }), undefined);
  assert.match(await send('持仓'), /空 1[\s\S]*10012.00/);
  assert.match(await send('收益'), /\+12.00 USDT（\+0.12%）/);
  assert.match(await send('行情'), /123 USDT[\s\S]*24h\s+\+2.50%/);
  assert.match(await send('状态'), /当前持仓[\s\S]*BTCUSDT/);
  assert.match(await send('策略'), /20 \/ 60/);
  assert.match(await send('实盘买入'), /模拟盘指令/);
  assert.equal(calls.length, 6);
});

test('扫码未返回用户标识时必须先私聊输入本机绑定码，群授权一次有效且可撤销', async () => {
  const { commands, send, saved } = fixture({});
  const group = { group: 'g1', sender: 'member' };
  assert.equal(await send('状态'), undefined);
  assert.equal(await send('绑定 12345678'), undefined);
  assert.equal(commands.pair(), '12345678');
  assert.equal(await send('绑定 12345678', group), undefined);
  assert.match(await send('绑定 12345678'), /已绑定/);
  assert.equal(commands.pair(), undefined);
  assert.equal(saved[0].owner, 'owner');
  assert.match(await send('绑定群'), /绑定群 12345678/);
  assert.match(await send('绑定群 00000000', group), /口令不正确/);
  assert.match(await send('「绑定群 12345678」', group), /群聊已绑定/);
  assert.equal(await send('绑定群 12345678', { group: 'g2' }), undefined);
  assert.match(await send('状态', { ...group, sender: 'stranger' }), /运行中/);
  assert.match(await send('状态', group), /运行中/);
  assert.match(await send('<@bot> 状态', {
    ...group, type: 'GROUP_MESSAGE_CREATE', mentions: [{ id: 'bot', is_you: true }]
  }), /运行中/);
  assert.match(await send('解绑群'), /关闭/);
  assert.equal(await send('状态', group), undefined);
});

test('暂停和恢复需要同一会话的有效确认码，状态改变或重复确认不执行', async () => {
  const { calls, send, state, expire } = fixture({ owner: 'owner', group: 'g', member: 'm' });
  assert.match(await send('暂停模拟盘'), /确认 12345678/);
  const check = '确认 12345678';
  assert.match(await send(check, { group: 'g', sender: 'm' }), /无效/);
  assert.match(await send('确认 11111111'), /无效/);
  expire();
  assert.match(await send(check), /过期/);
  await send('暂停交易');
  await send('取消');
  assert.match(await send(check), /无效/);
  assert.equal(state.running, true);
  await send('暂停');
  assert.match(await send(check), /已暂停/);
  assert.match(await send(check), /无效/);
  await send('恢复模拟盘');
  state.settings = { ...state.settings, capital: 3000 };
  assert.match(await send(check), /改变/);
  await send('恢复交易');
  assert.match(await send(check), /已恢复/);
  assert.deepEqual(calls.filter(c => c.action), [
    { action: '/pause', settings: undefined }, { action: '/start', settings: state.settings }
  ]);
});

test('慢回复先发思考中，快回复只发最终结果', async () => {
  const replies = [];
  const commands = createCommands({ owner: 'owner' }, () => {}, {
    thinkMs: 30,
    ask: async () => {
      await new Promise(resolve => setTimeout(resolve, 80));
      return '分析完成';
    }
  });
  const data = { id: 'slow', content: '分析一下今天心情', timestamp: new Date().toISOString(), author: { user_openid: 'owner' } };
  await commands.receive(dm, data, (_, text) => { replies.push(text); });
  assert.deepEqual(replies, ['💭 思考中，请稍等…', '分析完成']);
  const fast = [];
  await commands.receive(dm, { ...data, id: 'fast', content: '帮助' }, (_, text) => { fast.push(text); });
  assert.equal(fast.length, 1);
  assert.match(fast[0], /模拟盘指令/);
});

test('QQ 官方鉴权、订阅、被动回复、令牌刷新和拒绝无权限的重连', async t => {
  let socket, auth = 0;
  const calls = [], frames = [], statuses = [];
  class Socket {
    constructor(url) { assert.equal(url, 'wss://api.bot.qq.com/websocket/'); socket = this; }
    send(message) { frames.push(JSON.parse(message)); }
    receive(event) { this.onmessage({ data: JSON.stringify(event) }); }
    close() {}
  }
  const request = async (url, init) => {
    assert.equal(new URL(url).origin, 'https://api.bot.qq.com');
    if (url.endsWith('getAppAccessToken')) {
      assert.deepEqual(JSON.parse(init.body), { appId: '1', clientSecret: 'fake' });
      return Response.json({ access_token: 'token-' + ++auth, expires_in: '7200' });
    }
    assert.equal(init.headers.Authorization, 'QQBot token-' + auth);
    if (url.endsWith('/gateway')) return Response.json({ url: 'wss://api.bot.qq.com/websocket/' });
    calls.push({ url, body: JSON.parse(init.body) });
    return Response.json(calls.length === 1 ? { err_code: 40011027 } : { id: 'sent' });
  };
  const commands = createCommands({ owner: 'person', group: 'g', member: 'm' }, () => {});
  const stop = connect({ appId: '1', appSecret: 'fake' }, commands.receive, status => statuses.push(status), { Socket, request });
  t.after(stop);
  await new Promise(resolve => setImmediate(resolve));
  socket.receive({ op: 10, d: { heartbeat_interval: 45000 } });
  assert.equal(frames[0].d.intents, 1 << 25);
  assert.equal(frames[0].d.token, 'QQBot token-1');
  socket.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'session' } });
  const data = { id: 'message', content: '帮助', timestamp: new Date().toISOString(), author: { user_openid: 'person' } };
  socket.receive({ op: 0, s: 2, t: dm, d: data });
  socket.receive({ op: 0, s: 3, t: at, d: { ...data, group_openid: 'g', author: { member_openid: 'm' } } });
  socket.receive({
    op: 0, s: 4, t: 'GROUP_MESSAGE_CREATE',
    d: { ...data, id: 'full', content: '<@bot> 帮助', group_openid: 'g', author: { member_openid: 'm' }, mentions: [{ id: 'bot', is_you: true }] }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[0], calls[1]);
  assert.match(calls[1].url, /users\/person\/messages$/);
  assert.match(calls[2].url, /groups\/g\/messages$/);
  assert.match(calls[3].url, /groups\/g\/messages$/);
  assert.equal(calls[2].body.msg_id, 'message');
  assert.equal(calls[2].body.msg_seq, 1);
  assert.equal(calls[3].body.msg_id, 'full');
  socket.onclose({ code: 4014 });
  assert.deepEqual(statuses, ['connecting', 'online', 'error']);
});

test('同一条消息的多次被动回复会递增 msg_seq', async t => {
  let socket;
  const calls = [];
  class Socket {
    constructor(url) { assert.equal(url, 'wss://api.bot.qq.com/websocket/'); socket = this; }
    send() {}
    receive(event) { this.onmessage({ data: JSON.stringify(event) }); }
    close() {}
  }
  const stop = connect({ appId: '1', appSecret: 'fake' }, async (_type, _data, reply) => {
    await reply({ sender: 'person', id: 'twice' }, '思考中，请稍等…');
    await reply({ sender: 'person', id: 'twice' }, '分析完成');
  }, () => {}, {
    Socket,
    request: async (url, init) => {
      if (url.endsWith('getAppAccessToken')) return Response.json({ access_token: 'token-seq', expires_in: '7200' });
      if (url.endsWith('/gateway')) return Response.json({ url: 'wss://api.bot.qq.com/websocket/' });
      calls.push(JSON.parse(init.body));
      return Response.json({ id: 'sent' });
    }
  });
  t.after(stop);
  await new Promise(resolve => setImmediate(resolve));
  socket.receive({ op: 10, d: { heartbeat_interval: 45000 } });
  socket.receive({ op: 0, s: 1, t: 'READY', d: { session_id: 'session-2' } });
  socket.receive({
    op: 0, s: 2, t: dm,
    d: { id: 'twice', content: '分析 BTC', timestamp: new Date().toISOString(), author: { user_openid: 'person' } }
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.map(item => [item.msg_seq, item.content]), [[1, '思考中，请稍等…'], [2, '分析完成']]);
});

test('QQ 扫码取消后拒绝迟到的授权，本机凭证文件受限，状态接口不包含密钥', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-qq-'));
  const file = path.join(dir, 'qq.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let cb, stopped = false;
  const opts = {
    file, startQrConnect(handlers) { cb = handlers; return () => {}; },
    qrImage: () => 'local-image', gateway(_binding, _receive, status) {
      status('online'); return () => { stopped = true; };
    }
  };
  const bridge = createBridge(opts);
  t.after(bridge.stop);
  bridge.act('/connect');
  const credentials = [{ appId: '42', appSecret: 'dont-share', userOpenid: 'user' }];
  bridge.act('/cancel');
  cb.onSuccess(credentials);
  assert.equal(fs.existsSync(file), false);
  bridge.act('/connect');
  cb.onQrDisplayed('https://q.qq.com/test');
  assert.equal(bridge.act('/status').image, 'local-image');
  cb.onSuccess(credentials);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(bridge.act('/status').phase, 'online');
  assert.doesNotMatch(JSON.stringify(bridge.act('/status')), /dont-share|user|local-image/);
  bridge.stop();
  assert.ok(stopped);
  const restarted = createBridge(opts);
  assert.equal(restarted.act('/status').phase, 'online');
  restarted.act('/disconnect');
  assert.equal(fs.existsSync(file), false);
});

test('绑定页仅接受本机同源 JSON，不能跨域或通过静态资源读取密钥', () => {
  const server = createServer({ act() { return { phase: 'idle' }; } });
  const host = '127.0.0.1:8769';
  const headers = { host, origin: 'http://' + host, 'content-type': 'application/json' };
  function check(method, url, overrides = {}) {
    let code;
    server.emit('request', { method, url, headers: { ...headers, ...overrides } },
      { setHeader() {}, writeHead(value) { code = value; }, end() {} });
    return code;
  }
  assert.equal(check('GET', '/'), 200);
  assert.equal(check('GET', '/.quantforge/qq.json'), 403);
  assert.equal(check('POST', '/status', { origin: 'https://example.org' }), 403);
  assert.equal(check('POST', '/connect', { host: 'example.org' }), 403);
  assert.equal(check('POST', '/disconnect', { 'content-type': 'text/plain' }), 403);
  assert.equal(check('POST', '/status'), 200);
});

test('QQ 模拟盘指令只访问本机，不携带 QQ 凭证', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    return Response.json(initialState());
  });
  await paper();
  await paper('/pause');
  assert.equal(calls[0].url, 'http://127.0.0.1:8768/api/robot');
  assert.equal(calls[1].init.headers.Origin, 'http://127.0.0.1:8768');
  assert.equal(calls[1].init.body, '{}');
});

test('QQ 风控和策略展示四项限制，日亏熔断不能通过恢复指令绕过', async () => {
  const { send, state, calls } = fixture();
  state.settings = { ...state.settings, maxHoldMinutes: 0 };
  assert.match(await send('风控'), /单笔最大亏损 100 USDT · 最长持仓 关闭/);
  assert.match(await send('策略'), /单日亏损上限 500 USDT · 总权益回撤上限 10%/);
  state.running = false;
  Object.assign(state.risk, { halted: true, reason: '单日亏损达到上限', dailyLoss: 500 });
  assert.match(await send('状态'), /风控已熔断/);
  assert.match(await send('恢复'), /08:00/);
  assert.ok(calls.every(call => !call.action));
});
