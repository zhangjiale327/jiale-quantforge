'use strict';

const { recognize, readImage, maxBytes } = require('../position-image');
const { position, review, chartSummary } = require('../position-review');

const hosts = new Set(['multimedia.nt.qq.com', 'multimedia.nt.qq.com.cn', 'gchat.qpic.cn', 'c2cpicdw.qpic.cn']);
const example = '手填或更正请整行发送，例如「仓位 BTC 多 65000 10x 强平 59000」。杠杆和强平价可省略。';
const guide = '📷 请裁剪到一个币安 USDT 永续仓位，遮住 UID、余额和二维码，私聊发送 PNG 或 JPEG（≤8 MB）。\n' + example;

async function download(image, request = fetch) {
  const raw = image?.url;
  if (typeof raw !== 'string' || !raw || raw.length > 8192 || image.size > maxBytes) throw new Error();
  const url = new URL(raw.includes('://') ? raw : 'https://' + raw.replace(/^\/\//, ''));
  if (url.protocol !== 'https:' || !hosts.has(url.hostname) || url.port || url.username || url.password) throw new Error();
  const res = await request(url, { signal: AbortSignal.timeout(10000), redirect: 'error', cache: 'no-store' });
  if (!res.ok || Number(res.headers.get('content-length')) > maxBytes ||
      !/^image\/(?:png|jpe?g)(?:;|$)/i.test(res.headers.get('content-type') || '')) {
    await res.body?.cancel();
    throw new Error();
  }
  return readImage(res.body);
}

const imageRequest = text => /^(?:仓位分析|分析仓位|分析我的仓位|分析当前仓位|截图分析|分析上图|上图)$/.test(text) ||
  /(?:上图|[上这那](?:一|个)?张图|刚(?:才)?发的图|截图|图片|图中|图里)/.test(text) &&
    /分析|看看|看下|仓位|持仓|操作|怎么办|处理|解读|诊断/.test(text);
const groupGuide = '群里请把单仓截图、@机器人 和「分析仓位」一起发出。群内回复所有人可见，先遮住 UID、余额和二维码，敏感信息请用本人私聊。';
const isImage = item => /^image\/(?:png|jpe?g)(?:;|$)/i.test(item?.content_type || '');
const ttl = 120000;

// A passive group event only retains a short-lived reference. Fetch on the sender's own request.
function createPositionReview({ now, read = download, identify = recognize, analyze = review, chart = chartSummary }) {
  const sessions = new Map();
  const keyFor = (group, sender) => JSON.stringify([group, sender]);
  function remove(key) {
    clearTimeout(sessions.get(key)?.timer);
    sessions.delete(key);
  }
  function clear() {
    for (const key of sessions.keys()) remove(key);
  }
  function store(key, value, until = now() + ttl) {
    remove(key);
    if (until <= now()) return;
    if (sessions.size >= 100) remove(sessions.keys().next().value);
    const timer = setTimeout(() => remove(key), until - now());
    timer.unref();
    sessions.set(key, { ...value, until, timer });
  }
  function remember(group, sender, data) {
    const key = keyFor(group, sender);
    const items = data.attachments;
    if (!items.some(isImage)) return;
    if (sessions.get(key)?.sentAt > Date.parse(data.timestamp)) return;
    remove(key);
    if (items.length !== 1 || !isImage(items[0])) return;
    const { url, size, content_type } = items[0];
    store(key, { sentAt: Date.parse(data.timestamp), attachment: { url, size, content_type }, id: data.id }, Date.parse(data.timestamp) + ttl);
  }
  function preview(data, key, group) {
    const { symbol, side, entry, leverage, liquidation } = data;
    const direction = { long: '多仓', short: '空仓' }[side];
    const lines = ['🔎 核对仓位 · USDT 永续',
      [symbol || '合约待填', direction || '方向待填', leverage ? leverage + '×' : '杠杆未知'].join(' · '),
      '开仓均价 ' + (entry || '待填') + ' · 强平价 ' + (liquidation || '未知')];
    if (data.sideInferred) lines.push('⚠️ 方向由图中标记价、强平价和盈亏交叉推算，请重点核对多空。');
    if (symbol && direction && entry) {
      store(key, { data: position(data) });
      lines.push(group ? '请核对。2 分钟内 @我「确认分析」会在本群公开结果，@我「取消」可清除。' :
        '无误请在 2 分钟内回复「确认分析」，或发送「取消」。只读，不下单。');
    } else {
      const missing = [!symbol && '合约', !direction && '多空方向', !entry && '开仓均价'].filter(Boolean);
      lines.push('缺少' + missing.join('、') + '。请改发币安「持仓」卡片，不能用止盈线或当前价推算开仓价。');
    }
    const hint = symbol && (!direction || !entry)
      ? '请补充「仓位 ' + symbol + ' 多或空 实际开仓均价」，将方向和均价换成真实值。杠杆和强平价可选。' : example;
    return [...lines, group ? '群内回复公开。' + hint : hint].join('\n');
  }
  async function image(items, group, sender) {
    const key = keyFor(group, sender);
    remove(key);
    if (items.length !== 1 || !isImage(items[0])) return group ? groupGuide : guide;
    let bytes;
    try { bytes = await read(items[0]); }
    catch { return '未能读取 QQ 截图。请重发 PNG 或 JPEG（≤8 MB），或改用本机网页。\n' + example; }
    try {
      const data = await identify(bytes);
      const check = preview(data, key, group);
      if (!data.symbol || (data.side && data.entry)) return check;
      let info;
      try { info = await chart(data.symbol); }
      catch { info = '暂时无法核对该合约的币安行情，请检查币种或稍后再试。'; }
      return '📈 暂按 ' + data.symbol + ' 查看公开行情，未判断个人仓位\n' + info + '\n\n' + check;
    } catch (error) { return error.message + '\n' + example; }
  }
  async function command(text, group, sender, reference) {
    const key = keyFor(group, sender);
    if (['取消', '清空对话'].includes(text)) remove(key);
    const item = sessions.get(key);
    const current = item && now() < item.until;
    if (imageRequest(text)) {
      if (current && item.attachment && (!reference || reference.message_id === item.id)) {
        return image([item.attachment], group, sender);
      }
      if (current && item.data && !reference) {
        return '请先核对上一条仓位信息。无误请' + (group ? '在本群 @我发送' : '回复') + '「确认分析」，有误请重新发图或更正。';
      }
      return group ? '没收到你在本群最近 2 分钟内对应的图片，QQ 可能只推送了 @ 消息。\n' + groupGuide : guide;
    }
    if (text === '确认分析') {
      if (!current || !item.data) return '没有待确认的仓位或已过期。\n' + (group ? groupGuide : guide);
      remove(key);
      try {
        const result = await analyze(item.data);
        return '📊 ' + result.title + '\n\n' + result.detail;
      } catch (error) { return error.message + '\n请重新发送截图或手填仓位。'; }
    }
    if (!/^仓位(?:\s|$)/.test(text)) return;
    remove(key);
    const fields = /^仓位\s+(\S+)\s+(多|空|多仓|空仓|long|short)\s+(\d+(?:\.\d+)?)(?:\s+(\d{1,3})[x×倍])?(?:\s+强平价?\s*(\d+(?:\.\d+)?))?$/i.exec(text);
    if (!fields) return group ? groupGuide + '\n' + example : guide;
    const [, symbol, side, entry, leverage, liquidation] = fields;
    const input = { symbol, side: /^(多|long)/i.test(side) ? 'long' : 'short', entry, leverage, liquidation };
    try { return preview(position(input), key, group); }
    catch (error) { return error.message + '\n' + example; }
  }
  return { image, command, remember, clear };
}

module.exports = { createPositionReview, download, imageRequest };
