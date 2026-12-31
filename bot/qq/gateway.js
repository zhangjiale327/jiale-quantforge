'use strict';

const base = 'https://api.bot.qq.com';
const fatalClose = new Set([4001, 4002, 4010, 4011, 4012, 4013, 4014, 4914, 4915]);

// Only one QQ bot and one shard. No public HTTP callback or inbound socket.
function connect({ appId, appSecret }, onEvent, onStatus, { request = fetch, Socket = WebSocket } = {}) {
  const controller = new AbortController();
  let cached, refreshing, socket, reconnect, heartbeat, deadline;
  let session, sequence = null, delay = 2000, stopped = false;
  const seqs = new Map();

  async function api(path, body, auth, retry = true) {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = 'QQBot ' + auth;
    const response = await request(base + path, {
      method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body), redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
    });
    const data = await response.json();
    const code = Number(data.err_code || data.code || 0);
    if (auth && retry && (code === 40011027 || response.status === 401)) {
      if (cached?.value === auth) cached = null;
      return api(path, body, await token(), false);
    }
    if (!response.ok || code) {
      const error = new Error('QQ 接口请求失败');
      error.code = code || response.status;
      throw error;
    }
    return data;
  }

  async function token() {
    if (cached && Date.now() < cached.until) return cached.value;
    if (!refreshing) {
      refreshing = api('/app/getAppAccessToken', { appId, clientSecret: appSecret }).then(data => {
        if (!data.access_token || !(Number(data.expires_in) > 0)) throw new Error('QQ 凭证无效');
        cached = { value: data.access_token, until: Date.now() + Math.max(1, data.expires_in - 60) * 1000 };
        return cached.value;
      }).finally(() => { refreshing = null; });
    }
    return refreshing;
  }

  async function reply(target, content) {
    if (!content || stopped) return;
    const { group, sender, id } = target;
    const key = JSON.stringify([group || '', sender || '', id]);
    const now = Date.now();
    for (const [item, expiry] of seqs) if (expiry.until <= now) seqs.delete(item);
    const seq = (seqs.get(key)?.seq || 0) + 1;
    seqs.set(key, { seq, until: now + 180000 });
    const path = '/v2/' + (group ? 'groups/' : 'users/') + encodeURIComponent(group || sender) + '/messages';
    await api(path, { content, msg_type: 0, msg_id: id, msg_seq: seq }, await token());
  }

  function closeSocket() {
    clearInterval(heartbeat);
    clearTimeout(deadline);
    const old = socket;
    socket = null;
    old?.close();
  }

  function retry(code) {
    closeSocket();
    if (stopped) return;
    if (fatalClose.has(code) || [100007, 100016, 10004, 401, 403].includes(code)) {
      onStatus('error', 'QQ 拒绝连接（' + code + '），请检查机器人权限和绑定。');
      return;
    }
    if ([4006, 4007].includes(code) || (code >= 4900 && code <= 4913)) session = null;
    onStatus('waiting', '连接中断，稍后自动重连。');
    reconnect = setTimeout(open, delay + Math.random() * 1000);
    delay = Math.min(120000, delay * 2);
  }

  async function open() {
    onStatus('connecting');
    try {
      const info = await api('/gateway', undefined, await token());
      const url = new URL(info.url);
      if (url.protocol !== 'wss:' || !url.hostname.endsWith('.qq.com')) throw new Error('网关地址无效');
      const auth = 'QQBot ' + await token();
      if (stopped) return;
      const ws = socket = new Socket(url.href);
      let waiting = false, hello = false;
      deadline = setTimeout(() => retry(), 25000);
      ws.onclose = event => { if (socket === ws) retry(event.code); };
      ws.onerror = () => { if (socket === ws) retry(); };
      ws.onmessage = event => {
        if (socket !== ws || stopped) return;
        try {
          const { op, t, d, s } = JSON.parse(event.data);
          if (op === 10 && !hello) {
            hello = true;
            if (!(d.heartbeat_interval >= 1000)) return retry();
            if (!session) sequence = null;
            ws.send(JSON.stringify(session
              ? { op: 6, d: { token: auth, session_id: session, seq: sequence } }
              : { op: 2, d: { token: auth, intents: 1 << 25, shard: [0, 1], properties: {} } }));
            heartbeat = setInterval(() => {
              if (waiting || ws.readyState !== 1) return retry();
              waiting = true;
              ws.send(JSON.stringify({ op: 1, d: sequence }));
            }, d.heartbeat_interval);
          } else if (op === 11) {
            waiting = false;
          } else if (op === 7 || op === 9) {
            if (op === 9) session = null;
            retry();
          } else if (op === 0 && hello) {
            if (Number.isInteger(s)) sequence = s;
            if (t === 'READY' || t === 'RESUMED') {
              if (t === 'READY') session = d.session_id;
              clearTimeout(deadline);
              delay = 2000;
              onStatus('online');
            } else if (session && (t === 'C2C_MESSAGE_CREATE' || t === 'GROUP_AT_MESSAGE_CREATE' ||
                t === 'GROUP_MESSAGE_CREATE')) {
              onEvent(t, d, reply).catch(() => {
                if (socket === ws) onStatus('online', '指令处理或回复失败，请从本机控制台核对状态。');
              });
            }
          }
        } catch { retry(); }
      };
    } catch (error) {
      if (!stopped) retry(error.code);
    }
  }

  async function sendGroup(group, content) {
    if (stopped || typeof group !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(group) ||
        typeof content !== 'string' || !content) throw new Error('QQ 群推送不可用');
    await api('/v2/groups/' + encodeURIComponent(group) + '/messages',
      { content, msg_type: 0 }, await token());
  }

  async function sendUser(user, content) {
    if (stopped || typeof user !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(user) ||
        typeof content !== 'string' || !content) throw new Error('QQ 私聊推送不可用');
    await api('/v2/users/' + encodeURIComponent(user) + '/messages',
      { content, msg_type: 0 }, await token());
  }

  open();
  function stop() {
    stopped = true;
    clearTimeout(reconnect);
    controller.abort();
    closeSocket();
  }
  stop.sendGroup = sendGroup;
  stop.sendUser = sendUser;
  return stop;
}

module.exports = { connect };
