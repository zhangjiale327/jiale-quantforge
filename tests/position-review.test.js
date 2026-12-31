'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readImage, parsePosition, maxBytes } = require('../bot/position-image');
const { position, analyze, review } = require('../bot/position-review');
const { createCommands } = require('../bot/qq/commands');
const { download } = require('../bot/qq/position');

const symbol = 'BTCUSDT';
const long = { symbol, side: 'long', entry: 100, leverage: 10, liquidation: 70 };
const end = Date.UTC(2026, 4, 10, 12);
const time = end + 10000;
function market(sign = 1) {
  const frames = {};
  for (const key of ['5m', '1h', '4h']) {
    frames[key] = Array.from({ length: 30 }, (_, i) => {
      const close = 100 + sign * (i - 19);
      return { close, low: close - 1, high: close + 1, volume: 10, buy: sign === 1 ? 6 : 4 };
    });
  }
  return { symbol, frames, time, end, mark: 100 + sign * 10, funding: 0.0001 };
}

test('截图只按字段取值，区分三栏开仓、标记和强平价，忽略金额单位', () => {
  const box = (text, x, y) => ({ text, x, y, w: 12, h: 3 });
  const boxes = [box('BTCUSDT 永续', 0, 0), box('做多 10x', 25, 0), box('65 USDT', 50, 0),
    box('开仓均价（USDT）', 0, 20), box('标记价格', 25, 20), box('强平价格', 50, 20),
    box('65,000.10', 0, 25), box('65405.6', 25, 25), box('58900.26', 50, 25)];
  assert.deepEqual(parsePosition(boxes), { ...long, entry: 65000.1, liquidation: 58900.26 });
  assert.equal(parsePosition([...boxes, box('23', 0, 29)]).entry, null);
  assert.equal(parsePosition([...boxes, box('做空', 70, 0)]).side, '');
  assert.throws(() => parsePosition([...boxes, box('ETH/USDT', 0, 55)]), /多个仓位/);
  assert.throws(() => parsePosition([...boxes, box('开仓价格', 0, 55)]), /多个仓位/);
});

test('英文截图保留小数，不从盈亏或颜色猜测方向', () => {
  const parse = (...items) => parsePosition(items.map(text => ({ text })));
  assert.deepEqual(parse('1000PEPE/USDT Short 25×', 'Entry Price: 0.001', 'Liq. Price 0.0018'),
    { symbol: '1000PEPEUSDT', side: 'short', entry: 0.001, liquidation: 0.0018, leverage: 25 });
  assert.deepEqual(parse('持仓收益 +2.3%', '开仓均价 1,23', '标记价 10'),
    { symbol: '', side: '', leverage: null, liquidation: null, entry: null });
});

function tradingScreen({ title = '持有仓位（1） 当前委托（4）', badge = '室', pnl = '+5.18',
  mark = '0.142500', liquidation = '0.230200', entry = '0.1674' } = {}) {
  const box = (text, x, y, w = 20, h = 3) => ({ text, x, y, w, h });
  return [box('BTCUSDT 永续', 0, 1), box('开多', 10, 5), box('开空', 10, 10), box('O USDT', 40, 5),
    box('OUSDT', 40, 10), box(title, 0, 20), box(badge + ' ABCUSDT 永续', 0, 30), box('全仓 20X', 45, 30),
    box(pnl, 0, 40), box('持仓数量（USDT）', 0, 46), box('320.53', 0, 50),
    box('开色价格（USDT）', 0, 55), box('榜记价格（USD7', 35, 55), box('强平价格《0S0T', 70, 55),
    box(entry, 0, 60), box(mark, 35, 60), box(liquidation, 70, 60),
    box('止盈/止损 0.100000', 0, 65), box('手填示例 BTC 多 10000 10x 强平价可省略', 0, 85, 90, 10)];
}

test('只读持仓卡片，隔离上方下单面板、保证金、委托数和聊天示例', () => {
  const expected = { symbol: 'ABCUSDT', side: 'short', entry: 0.1674, leverage: 20, liquidation: 0.2302, sideInferred: true };
  assert.deepEqual(parsePosition(tradingScreen().reverse()), expected);
  assert.deepEqual(parsePosition(tradingScreen({ entry: '0,1674' })), expected);
  const direct = parsePosition(tradingScreen({ badge: '空' }));
  assert.equal(direct.side, 'short');
  assert.equal(direct.sideInferred, undefined);
  const noTab = ['开多', '开空', '0 USDT', 'O USDT', 'OUSDT', 'ABCUSDT 空', '开仓价 0.17'];
  assert.equal(parsePosition(noTab.map(text => ({ text }))).side, 'short');
  assert.equal(parsePosition([{ text: 'O/USDT 永续' }]).symbol, 'OUSDT');
});

test('模型不可用时本机核对图中浮盈和标记价，冲突或缺少数据不估算', () => {
  const read = params => parsePosition(tradingScreen(params), { snapshot: true });
  assert.deepEqual(read({}).snapshot, { mark: 0.1425, pnl: 5.18, mode: 'cross' });
  assert.equal(read({ pnl: '-5.18' }).snapshot, undefined);
  assert.equal(read({ badge: '多' }).snapshot, undefined);
  assert.equal(read({ mark: '' }).snapshot, undefined);
});

test('方向标识模糊时交叉核对盈亏和强平价，缺失或矛盾时不猜', () => {
  for (const item of [{ pnl: '-2' }, { pnl: '+0.00' }, { pnl: '' }, { mark: '' }, { liquidation: '' },
    { liquidation: '0.1' }, { mark: '0.1674' }, { mark: '0.230200' }]) {
    assert.equal(parsePosition(tradingScreen(item)).side, '');
  }
  assert.equal(parsePosition(tradingScreen({ liquidation: '0.1', pnl: '-5.18' })).side, 'long');
  assert.equal(parsePosition(tradingScreen({ mark: '0.18', pnl: '-5.18' })).side, 'short');
  assert.equal(parsePosition(tradingScreen({ entry: '' })).entry, null);
  assert.equal(parsePosition([{ text: '开多' }, { text: 'ABCUSDT' }]).side, '');
});

test('持仓页签未选、真实多仓和同合约多张卡片不拼接', () => {
  assert.throws(() => parsePosition(tradingScreen({ title: '持有仓位 (2)' })), /多个仓位/);
  assert.throws(() => parsePosition(tradingScreen({ title: '持仓 (0)' })), /数量为 0/);
  const one = tradingScreen({ title: 'Positions (1)' });
  assert.throws(() => parsePosition([...one, { text: 'DEFUSDT', x: 0, y: 80, h: 3 }]), /多个仓位/);
  assert.throws(() => parsePosition([...one, { text: '强平价格', x: 70, y: 80, h: 3 }]), /多个仓位/);
});

test('QQ 推算方向明确要求核对，用户确认后只将仓位字段交给分析器', async () => {
  const calls = [];
  const cmd = createCommands({ owner: 'me' }, assert.fail, { thinkMs: 0, positionOptions: {
    read: async () => Buffer.alloc(1), identify: async () => parsePosition(tradingScreen()),
    analyze: async data => { calls.push(data); return { title: '已分析', detail: data.symbol }; }
  } });
  async function send(id, event) {
    let answer;
    await cmd.receive('C2C_MESSAGE_CREATE', { id, timestamp: new Date().toISOString(),
      author: { user_openid: 'me' }, ...event }, (_, text) => { answer = text; });
    return answer;
  }
  const text = await send('1', { attachments: [{ content_type: 'image/jpeg' }] });
  assert.match(text, /ABCUSDT · 空仓 · 20×[\s\S]*推算[\s\S]*确认分析/);
  assert.deepEqual(calls, []);
  assert.match(await send('2', { content: '确认分析' }), /已分析/);
  assert.deepEqual(calls, [{ symbol: 'ABCUSDT', side: 'short', entry: 0.1674, leverage: 20, liquidation: 0.2302 }]);
});

test('拒绝无效方向、代码、开仓均价、杠杆和强平价', () => {
  assert.equal(position({ ...long, symbol: ' btc/usdt ' }).symbol, symbol);
  for (const item of [{ side: '多' }, { symbol: 'http://other' }, { entry: [] }, { entry: 0 },
    { entry: '1e3' }, { leverage: 126 }, { leverage: 1.5 }, { liquidation: -2 }, { liquidation: 'NaN' }]) {
    assert.throws(() => position({ ...long, ...item }));
  }
});

test('多空按方向计算价差，杠杆不放大价差，不把最新收盘计入前 12 根区间', () => {
  for (const sign of [1, -1]) {
    const data = sign === 1 ? long : { ...long, side: 'short', liquidation: 130 };
    const report = analyze(data, market(sign), time);
    assert.equal(report.status, '可继续观察持有');
    assert.ok(Math.abs(report.change - 0.1) < 1e-9);
    assert.equal(report.distance, sign === 1 ? 40 / 110 : 40 / 90);
    assert.equal(report.expiresAt, time + 90000);
    assert.equal(sign === 1 ? report.high : report.low, sign === 1 ? 110 : 90);
    assert.match(report.detail, /未乘杠杆/);
  }
});

test('强平风险优先。缺少强平价或主动成交数据时不发持有结论', () => {
  for (const liquidation of [107, 100]) {
    assert.equal(analyze({ ...long, liquidation }, market(), time).status, '优先降低强平风险');
  }
  assert.throws(() => analyze({ ...long, liquidation: 110 }, market(), time), /触及/);
  assert.equal(analyze({ ...long, liquidation: null }, market(), time).status, '暂缓加仓');
  const m = market();
  m.frames['5m'].at(-1).buy = NaN;
  assert.equal(analyze(long, m, time).status, '暂缓加仓');
  assert.equal(analyze({ ...long, side: 'short', liquidation: 92 }, market(-1), time).status, '优先降低强平风险');
});

test('多仓跌破、空仓突破才触发退出评估，收回后避免误报', () => {
  for (const sign of [1, -1]) {
    const m = market(-sign);
    m.frames['5m'].at(-1).close -= 2 * sign;
    m.mark -= 2 * sign;
    const data = sign === 1 ? long : { ...long, side: 'short', liquidation: 130 };
    assert.equal(analyze(data, m, time).status, '优先评估退出');
    m.mark = 100;
    assert.equal(analyze(data, m, time).status, '考虑减仓');
  }
});

test('过期、未来、合约不匹配、跨 5 分钟收盘和缺失 K 线时停止分析', async () => {
  const m = market();
  for (const override of [{ time: time - 90000 }, { time: time + 6000 }, { symbol: 'ETHUSDT' }, { mark: NaN }, { frames: {} }]) {
    assert.throws(() => analyze(long, { ...m, ...override }, time));
  }
  const next = end + 300000;
  assert.equal(analyze(long, { ...m, time: next - 50 }, next - 40).expiresAt, next);
  assert.throws(() => analyze(long, { ...m, time: next - 50 }, next), /过期/);
  await assert.rejects(review(long, { load: async () => { throw new Error('private'); } }), /无法取得完整/);
});

test('仅查询合约代号，三个周期结束于已收盘边界，相同区间复用缓存，K 线缺口拒绝', async t => {
  const seen = [];
  let gap = false;
  t.mock.method(global, 'fetch', async (url, options) => {
    assert.equal(url.host, 'fapi.binance.com');
    assert.equal(options.redirect, 'error');
    seen.push(url.pathname);
    if (url.pathname.endsWith('exchangeInfo')) return Response.json({ symbols: [
      { symbol, status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT', marginAsset: 'USDT' }
    ] });
    assert.equal(url.searchParams.get('symbol'), symbol);
    if (url.pathname.endsWith('premiumIndex')) return Response.json({ symbol, time, markPrice: '110' });
    assert.deepEqual([...url.searchParams.keys()], ['symbol', 'interval', 'limit', 'endTime']);
    const step = { '5m': 300000, '1h': 3600000, '4h': 14400000 }[url.searchParams.get('interval')];
    const until = Number(url.searchParams.get('endTime')) + 1;
    assert.equal(until, end + (gap && step === 300000 ? step : 0));
    return Response.json(Array.from({ length: 30 }, (_, i) => {
      const start = until - (30 - i) * step;
      return [gap && i === 3 ? start + 1 : start, 110, 111, 109, 110, 5, start + step - 1, 0, 0, 3];
    }));
  });
  await review(long, { now: () => time });
  await review(long, { now: () => time + 1 });
  assert.equal(seen.filter(p => p.endsWith('klines')).length, 3);
  assert.equal(seen.filter(p => p.endsWith('premiumIndex')).length, 2);
  gap = true;
  await assert.rejects(review(long, { now: () => time + 300000 }), /无法取得完整/);
  await assert.rejects(review({ ...long, symbol: 'ETH' }, { now: () => time }), /无法取得完整/);
});

test('QQ 只读白名单 HTTPS 图片，检查类型、签名与累计字节数，禁止跟随重定向', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  let calls = 0;
  const request = async (url, options) => {
    calls++;
    assert.equal(url.protocol, 'https:');
    assert.equal(options.redirect, 'error');
    return new Response(png, { headers: { 'Content-Type': 'image/png' } });
  };
  for (const url of ['http://gchat.qpic.cn/p', 'https://gchat.qpic.cn.other/p', 'https://a@gchat.qpic.cn/p',
    'https://gchat.qpic.cn:4433/p', 'http://127.0.0.1/', 'file:///p']) await assert.rejects(download({ url }, request));
  assert.equal(calls, 0);
  const image = { url: 'multimedia.nt.qq.com.cn/download?x=1' };
  assert.deepEqual(await download(image, request), png);
  await assert.rejects(download(image, async () => new Response('text')));
  await assert.rejects(readImage([Buffer.from('bad')]), /PNG/);
  await assert.rejects(readImage([png, Buffer.alloc(maxBytes)]), /8 MB/);
});

function qq() {
  let clock = time, id = 0;
  const seen = [];
  const cmd = createCommands({ owner: 'owner', group: 'group', member: 'member' }, () => seen.push('save'), {
    now: () => clock, thinkMs: 0,
    robot: async () => seen.push('robot'), ask: async () => seen.push('model'),
    positionOptions: {
      read: async item => { seen.push('download'); if (!item.url) throw new Error('secret'); return Buffer.alloc(0); },
      identify: async () => { seen.push('ocr'); return long; },
      analyze: async data => { seen.push(data); return { title: '分析完成', detail: data.symbol }; }
    }
  });
  async function send(content, options = {}) {
    const { group, sender = 'owner', ...rest } = options;
    const event = {
      content, id: String(++id), timestamp: new Date(clock).toISOString(),
      author: group ? { member_openid: 'member' } : { user_openid: sender }, group_openid: group, ...rest
    };
    let answer;
    await cmd.receive(group ? 'GROUP_AT_MESSAGE_CREATE' : 'C2C_MESSAGE_CREATE', event, (_, text) => { answer = text; });
    return answer;
  }
  return { send, seen, expire() { clock += 120000; } };
}
const photo = { attachments: [{ content_type: 'image/jpeg', url: 'https://gchat.qpic.cn/x' }], message_type: 7 };

test('QQ 识图拒绝未绑定用户和群，不执行附言，不调用模型与模拟盘，确认一次后删除', async () => {
  const { send, seen } = qq();
  for (const options of [{ sender: 'other' }, { group: 'other' }, { timestamp: new Date(0).toISOString() }]) {
    assert.equal(await send(undefined, { ...photo, ...options }), undefined);
  }
  assert.deepEqual(seen, []);
  assert.match(await send('暂停模拟盘', { ...photo, id: 'abc' }), /核对仓位[\s\S]*BTCUSDT · 多仓/);
  assert.equal(await send(undefined, { ...photo, id: 'abc' }), undefined);
  assert.match(await send('确认分析', { group: 'group' }), /本人私聊/);
  assert.deepEqual(seen, ['download', 'ocr']);
  assert.match(await send('确认分析'), /分析完成/);
  assert.deepEqual(seen, ['download', 'ocr', long]);
  assert.match(await send('确认分析'), /过期/);
  assert.equal(seen.length, 3);
});

test('QQ 允许无文字的图片和整行更正，过期、取消、失败的新图和非图片均不会沿用旧仓位', async () => {
  const { send, seen, expire } = qq();
  assert.match(await send(undefined, photo), /确认分析/);
  assert.match(await send('仓位 ETH 空 3500 20x 强平 3600'), /ETHUSDT · 空仓 · 20×/);
  assert.match(await send('确认分析'), /分析完成/);
  assert.deepEqual(seen.at(-1), { symbol: 'ETHUSDT', side: 'short', entry: 3500, leverage: 20, liquidation: 3600 });
  assert.match(await send('仓位 BTC 多 60000'), /强平价 未知/);
  expire();
  assert.match(await send('确认分析'), /过期/);
  await send(undefined, photo);
  await send('取消');
  assert.match(await send('确认分析'), /过期/);
  await send(undefined, photo);
  assert.match(await send('绑定 12345678', { attachments: [{ content_type: 'image/png' }] }), /未能读取/);
  assert.match(await send('确认分析'), /过期/);
  await send(undefined, photo);
  await send('暂停', { attachments: [{ content_type: 'audio/mp3' }] });
  assert.match(await send('确认分析'), /过期/);
  assert.ok(seen.every(x => x === 'download' || x === 'ocr' || x.symbol === 'ETHUSDT'));
});
