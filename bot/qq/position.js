'use strict';

const { recognize, readImage, maxBytes } = require('../position-image');
const { position, review } = require('../position-review');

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

// One command handler per binding. Only the owner can create or consume a draft.
function createPositionReview({ now, read = download, identify = recognize, analyze = review }) {
  let draft, timer;
  function clear() {
    clearTimeout(timer);
    draft = null;
  }
  function preview(data) {
    const { symbol, side, entry, leverage, liquidation } = data;
    const direction = { long: '多仓', short: '空仓' }[side];
    const lines = ['🔎 核对仓位 · USDT 永续',
      [symbol || '合约待填', direction || '方向待填', leverage ? leverage + '×' : '杠杆未知'].join(' · '),
      '开仓均价 ' + (entry || '待填') + ' · 强平价 ' + (liquidation || '未知')];
    if (symbol && direction && entry) {
      draft = { data: position(data), until: now() + 120000 };
      timer = setTimeout(clear, 120000);
      timer.unref();
      lines.push('无误请在 2 分钟内回复「确认分析」，或发送「取消」。只读，不下单。');
    } else lines.push('缺少必要信息，请补全后再分析。');
    return [...lines, example].join('\n');
  }
  async function image(items) {
    clear();
    if (items.length !== 1 || !/^image\/(?:png|jpe?g)$/i.test(items[0]?.content_type || '')) return guide;
    let bytes;
    try { bytes = await read(items[0]); }
    catch { return '未能读取 QQ 截图。请重发或改用本机网页。\n' + example; }
    try { return preview(await identify(bytes)); }
    catch (error) { return error.message + '\n' + example; }
  }
  async function command(text, group) {
    if (!group && ['取消', '清空对话'].includes(text)) clear();
    if (!/^(?:仓位分析|分析我的仓位|分析当前仓位|截图分析|确认分析|仓位(?:\s.*)?)$/su.test(text)) return;
    if (group) return '仓位分析仅限已绑定的本人私聊，请勿在群内发送仓位信息。';
    if (text === '确认分析') {
      const item = draft;
      clear();
      if (!item || now() >= item.until) return '没有待确认的仓位或已过期。\n' + guide;
      try {
        const result = await analyze(item.data);
        return '📊 ' + result.title + '\n\n' + result.detail;
      } catch (error) { return error.message + '\n请重新发送截图或手填仓位。'; }
    }
    clear();
    const fields = /^仓位\s+(\S+)\s+(多|空|多仓|空仓|long|short)\s+(\d+(?:\.\d+)?)(?:\s+(\d{1,3})[x×倍])?(?:\s+强平价?\s*(\d+(?:\.\d+)?))?$/i.exec(text);
    if (!fields) return guide;
    const [, symbol, side, entry, leverage, liquidation] = fields;
    try { return preview(position({ symbol, side: /^(多|long)/i.test(side) ? 'long' : 'short', entry, leverage, liquidation })); }
    catch (error) { return error.message + '\n' + example; }
  }
  return { image, command, clear };
}

module.exports = { createPositionReview, download };
