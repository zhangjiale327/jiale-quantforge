'use strict';

const { recognize, readImage, maxBytes } = require('../position-image');
const { impact, correction, price } = require('./position-impact');
const { followUp, interpret, needsPosition, mentionedSymbol, targetRequest } = require('./position-question');
const { answer } = require('./position-answer');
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
const followTime = 10 * 60000;
function targetLabel(q) {
  const kind = { profit: '止盈', stop: '止损', scenario: '平仓' }[q.intent];
  return price(q.level) + ' ' + (q.full ? (q.intent === 'scenario' ? '全部平仓' : kind + '并全部平仓') : kind);
}

const labels = { symbol: '合约', side: '多空方向', entry: '开仓均价', leverage: '杠杆', liquidation: '强平价' };

// The console owns the model and its shared quota. Group images always stay on local OCR.
async function identifyCard(bytes, group) {
  if (group) return recognize(bytes);
  const origin = 'http://127.0.0.1:8768';
  try {
    const response = await fetch(origin + '/api/position/qq-card', {
      method: 'POST', headers: { Origin: origin, 'Content-Type': bytes[0] === 137 ? 'image/png' : 'image/jpeg' },
      body: bytes, redirect: 'error', signal: AbortSignal.timeout(160000)
    });
    if (response.ok) return response.json();
    if (response.status === 400) {
      const result = await response.json();
      return { error: result.error || '识别失败，请重发单仓图。' };
    }
  } catch { /* An older or offline console must not prevent local recognition. */ }
  return recognize(bytes);
}


// A passive group event only retains a short-lived reference. Fetch on the sender's own request.
function createPositionReview({ now, read = download, identify = identifyCard, analyze = review, chart = chartSummary, classify }) {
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
  function waiting(item) {
    return item?.target?.until > now() ? item.target : undefined;
  }
  function newTarget(text) {
    const query = targetRequest(text);
    if (query) return { ...query, until: now() + ttl };
  }
  function remember(group, sender, data) {
    const key = keyFor(group, sender);
    const items = data.attachments;
    if (!items.some(isImage)) return;
    const previous = sessions.get(key);
    if (previous?.sentAt > Date.parse(data.timestamp)) return;
    const target = !previous?.data && !previous?.partial ? waiting(previous) : undefined;
    remove(key);
    if (items.length !== 1 || !isImage(items[0])) return;
    const { url, size, content_type } = items[0];
    store(key, { target, sentAt: Date.parse(data.timestamp), attachment: { url, size, content_type }, id: data.id }, Date.parse(data.timestamp) + ttl);
  }
  function preview(data, key, group, target) {
    const { symbol, side, entry, leverage, liquidation } = data;
    const direction = { long: '多仓', short: '空仓' }[side];
    const lines = ['🔎 核对仓位 · USDT 永续',
      '🪙 ' + [symbol || '合约待填', direction || '方向待填', leverage ? leverage + '×' : '杠杆未知'].join(' · '),
      '📥 开仓均价 ' + (entry || '待填'),
      '💥 强平价 ' + (liquidation || '未知')];
    if (target?.symbol && symbol && target.symbol !== symbol) {
      lines.push('上次目标对应其他合约，已清除。');
      target = undefined;
    }
    if (target && target.until > now()) {
      target = { ...target, symbol: symbol || target.symbol, until: now() + ttl };
      lines.push('🎯 待评估「' + targetLabel(target) + '」，仅分析，不挂单。');
    } else target = undefined;
    const missing = [...new Set([...['symbol', 'side', 'entry'].filter(k => !data[k]), ...(data.conflicts || [])])];
    if (data.sideInferred) lines.push('⚠️ 方向由图中标记价、强平价和盈亏交叉推算，请重点核对多空。');
    if (missing.length) {
      store(key, { partial: data, target });
      const help = { symbol: '合约 ETH', side: '空单', entry: '开仓价 3500', liquidation: '强平价 3800', leverage: '20倍' };
      lines.push((data.conflicts?.length ? '识别有冲突，请核对' : '缺少') + missing.map(k => labels[k]).join('、') +
        '。只需' + (group ? ' @我' : '') + '回复缺失项，例如「' + help[missing[0]] + '」。');
    } else {
      store(key, { data: position(data), snapshot: data.snapshot, target });
      lines.push(group ? '请核对。2 分钟内 @我「确认分析」会在本群公开结果，@我「取消」可清除。' :
        '无误请在 2 分钟内回复「确认分析」或「对的」。有误只需更正一项。');
    }
    return lines.join('\n');
  }
  async function assess(key, item, question, focused = false) {
    const { data, snapshot } = item;
    try {
      const q = focused ? await interpret(question, item.last, classify) : waiting(item);
      if (q?.intent === 'clarify') return '请说明想看平仓、止盈、止损还是盈亏。评估价位时一次写一个具体价格，请勿使用百分比、倍数或仓位比例代替价格。';
      const result = await analyze(data);
      if (result.expiresAt && result.expiresAt <= now()) throw new Error('行情已过期。');
      if (sessions.get(key) !== item || item.until <= now()) return '原仓位已过期或已更换，请重新发送单仓截图。';
      const { mark, change, status } = result;
      const last = { mark, change, status, question: q && { intent: q.intent, level: q.level, full: q.full } };
      const focusedAnswer = q && Number.isFinite(mark) && answer(data, result, snapshot, q, item.last);
      store(key, { data, snapshot, reviewed: true, last }, item.reviewed ? item.until : now() + followTime);
      if (focusedAnswer) return focusedAnswer;
      const personal = impact(data, result, snapshot, question);
      const detail = personal ? result.detail.split('\n').filter(line => !line.startsWith('开仓 ') && line !== result.advice).join('\n').trim() : result.detail;
      return ['📊 ' + result.title, personal, result.advice, detail,
        '按原仓位未变分析。10 分钟内可追问「要全平吗」「止盈设在某个价格可以吗」「现在呢」。换仓请发新图。'].filter(Boolean).join('\n\n');
    } catch (error) {
      return data.symbol + ' · ' + (data.side === 'short' ? '空单' : '多单') + ' · 开仓 ' + data.entry +
        '\n' + error.message + '\n未更新分析。可核对后回复「再分析」或更正单项。';
    }
  }
  async function image(items, group, sender, caption = '') {
    const key = keyFor(group, sender);
    const previous = sessions.get(key);
    const target = newTarget(caption) || (!previous?.data && !previous?.partial ? waiting(previous) : undefined);
    remove(key);
    if (items.length !== 1 || !isImage(items[0])) return group ? groupGuide : guide;
    let bytes;
    try { bytes = await read(items[0]); }
    catch { return '未能读取 QQ 截图。请重发 PNG 或 JPEG（≤8 MB），或改用本机网页。\n' + example; }
    try {
      const data = await identify(bytes, group);
      if (data.error) return data.error;
      const check = preview(data, key, group, target);
      const item = sessions.get(key);
      if (item?.data) {
        // Only private, corroborated cards qualify. Never treat an attachment caption as a command.
        if (!group && ((data.vision && !data.sideInferred) || data.snapshot)) {
          const question = String(caption || '').slice(0, 300);
          const report = await assess(key, item, question, !target && !imageRequest(question) && followUp(question));
          const warning = data.sideInferred ? '方向由图中价格和盈亏推算，请重点核对多空。' : '请核对方向和价格。';
          return (data.visionSkipped ? '🔎 本机识别，模型未复核。' : '🔎 识图初步分析。') + warning +
            '\n' + report + '\n可直接回复「开仓价 …」更正。';
        }
        return check + (data.visionSkipped ? '\n本次使用本机识别，未取得模型复核。' : '');
      }
      if (!data.symbol || data.conflicts?.length || data.entry || data.side) return check;
      let info;
      try { info = await chart(data.symbol); }
      catch { info = '暂时无法核对该合约的币安行情，请检查币种或稍后再试。'; }
      return '📈 ' + data.symbol + ' 公开行情，尚未判断个人仓位\n' + info + '\n\n' + check;
    } catch (error) { return error.message + '\n' + example; }
  }
  async function command(text, group, sender, reference) {
    const key = keyFor(group, sender);
    if (['取消', '清空对话'].includes(text)) remove(key);
    const item = sessions.get(key);
    const current = item && now() < item.until;
    if (item && !current) remove(key);
    const targeted = needsPosition(text);
    if (targeted && (!current || (!item.data && !item.partial)) && !imageRequest(text)) {
      const target = newTarget(text);
      if (current && item.attachment) {
        item.target = target;
        return '请 @我「分析上图」核对这笔仓位。' + (target ? '核对后会评估「' + targetLabel(target) + '」。' : '');
      }
      if (target) store(key, { target }, target.until);
      else remove(key);
      return [target ? '🎯 你想在 ' + targetLabel(target) + '。' : '',
        '没有可用的仓位快照，需要合约、多空方向和开仓均价。请重新发送单仓截图，或发「仓位 币种 多或空 开仓均价」。',
        target ? '2 分钟内补齐并回复「确认分析」，我会接着评估这个价位。' : '',
        group ? '群里每条消息都要 @我，结果全群可见。' : ''].filter(Boolean).join('\n');
    }
    const confirm = /^(?:确认分析|对的|对|没错|正确|是的|确认无误|没问题|可以分析了)[。！!]*$/.test(text);
    // A quote never supplies a position. Only use the current sender's own session.
    if (current && (item.data || item.partial) && (!reference || (targeted && !imageRequest(text)))) {
      const previous = item.data || item.partial;
      const patch = !reference && correction(text, previous);
      if (patch && !/^仓位\s/.test(text)) {
        const next = { ...previous, ...patch, conflicts: previous.conflicts?.filter(k => !(k in patch)) };
        if (patch.side) delete next.sideInferred;
        delete next.snapshot;
        try { return preview(next, key, group, waiting(item)); }
        catch (error) { return error.message; }
      }
      const symbol = mentionedSymbol(text);
      const same = !symbol || !previous.symbol || symbol === previous.symbol;
      if (!same && targeted) return '你问的合约与已核对的仓位不一致，请发送对应的单仓截图或手填仓位。';
      if (same && (imageRequest(text) || followUp(text) || confirm)) {
        if (!item.reviewed && targeted) item.target = newTarget(text);
        if (item.partial) {
          if (confirm) return '没有待确认的完整仓位。请补充缺失信息。';
          return preview(previous, key, group, waiting(item));
        }
        if (item.reviewed && confirm) return '已完成分析，没有待确认的操作。可问「现在呢」重新查行情，原确认已过期。';
        if (item.reviewed || confirm || (!item.target && /分析|看看|还能拿|怎么办|怎么操作|反弹|跌到|涨到/.test(text))) {
          return assess(key, item, text, !confirm && followUp(text) && !imageRequest(text));
        }
        return (waiting(item) ? '待评估「' + targetLabel(item.target) + '」。' : '') +
          '请先核对这笔仓位。无误回复「确认分析」，或直接更正一项。';
      }
    }
    if (imageRequest(text)) {
      if (current && item.attachment && (!reference || reference.message_id === item.id)) {
        return image([item.attachment], group, sender, text);
      }
      return group ? '没收到你在本群最近 2 分钟内对应的图片，QQ 可能只推送了 @ 消息。\n' + groupGuide : guide;
    }
    if (text === '确认分析') return '没有待确认的仓位或已过期。\n' + (group ? groupGuide : guide);
    if (!/^仓位(?:\s|$)/.test(text)) return;
    remove(key);
    const split = text.search(/[，,\s]+(?=止盈|止损)/);
    const manual = split < 0 ? text : text.slice(0, split);
    const target = split < 0 ? (!item?.data && !item?.partial ? waiting(item) : undefined) : newTarget(text.slice(split));
    if (split >= 0 && !target) return '请一次填写一个明确的止盈或止损价。' + example;
    const fields = /^仓位\s+(\S+)\s+(多|空|多仓|空仓|long|short)\s+(\d+(?:\.\d+)?)(?:\s+(\d{1,3})[x×倍])?(?:\s+强平价?\s*(\d+(?:\.\d+)?))?$/i.exec(manual);
    if (!fields) return group ? groupGuide + '\n' + example : guide;
    const [, symbol, side, entry, leverage, liquidation] = fields;
    const input = { symbol, side: /^(多|long)/i.test(side) ? 'long' : 'short', entry, leverage, liquidation };
    try { return preview(position(input), key, group, target); }
    catch (error) { return error.message + '\n' + example; }
  }
  return { image, command, remember, clear };
}

module.exports = { createPositionReview, download, imageRequest };
