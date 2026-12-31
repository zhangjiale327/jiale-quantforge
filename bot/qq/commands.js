'use strict';

const { randomInt, createHmac } = require('node:crypto');
const { createPositionReview, imageRequest } = require('./position');
const { needsPosition } = require('./position-question');
const { createLocalQuery } = require('./market');
const { formatAssistant, formatPaper, help } = require('./format');
const { resumeBlock } = require('../risk');
const local = 'http://127.0.0.1:8768';
const pin = () => String(randomInt(10000000, 100000000));
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function mentionedBot(data, appId) {
  const mentions = Array.isArray(data?.mentions) ? data.mentions : [];
  if (mentions.some(item => item && item.is_you === true)) return true;
  const ids = [appId, ...mentions.filter(item => item?.is_you).flatMap(item => [item.id, item.member_openid])]
    .filter(id => typeof id === 'string' && id);
  const content = String(data?.content || '');
  return ids.some(id => content.includes('<@' + id + '>') || content.includes('<@!' + id + '>'));
}

function normalizeCommand(content) {
  return String(content || '')
    .replace(/<@!?[^>\s]+>/g, ' ')
    .replace(/[「」『』“”"']/g, '')
    .trim()
    .replace(/^\/\s*/, '')
    .replace(/\s+/g, ' ');
}

async function paper(action = '', settings) {
  const options = { signal: AbortSignal.timeout(5000), redirect: 'error' };
  if (action) Object.assign(options, {
    method: 'POST', headers: { Origin: local, 'Content-Type': 'application/json' },
    body: JSON.stringify(settings || {})
  });
  const response = await fetch(local + '/api/robot' + action, options);
  if (!response.ok) throw new Error('无法操作本机模拟盘');
  return response.json();
}

function describe(command, state) {
  return formatPaper(command, state);
}

async function chat(session, question) {
  const response = await fetch(local + '/api/assistant', {
    method: 'POST', headers: { Origin: local, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, question }), signal: AbortSignal.timeout(175000), redirect: 'error'
  });
  if (!response.ok) throw new Error('助手不可用');
  return formatAssistant(await response.json());
}

function createCommands(binding, save, {
  robot = paper, now = Date.now, code = pin, market = createLocalQuery(), ask = chat, positionOptions, thinkMs = 1200
} = {}) {
  // Stable across gateway restarts. Never pass QQ identifiers to the assistant.
  const sessionFor = (group, sender) => 'qq_' + createHmac('sha256', binding.appSecret || '')
    .update(JSON.stringify([binding.appId, binding.owner, group, sender])).digest('hex');
  const holdings = createPositionReview({ ...positionOptions, now });
  const seen = new Map();
  let pending, invite, pairing;
  let active = true;
  let queue = Promise.resolve();
  const challenge = () => ({ code: code(), until: now() + 120000 });
  const current = item => item && item.until > now();
  function update(changes) {
    const next = { ...binding, ...changes };
    save(next);
    holdings.clear();
    binding = next;
    pending = invite = pairing = null;
  }

  async function execute(command, group, sender, reference) {
    const resultText = await holdings.command(command, group, sender, reference);
    if (resultText) return resultText;
    if (command === '取消') {
      pending = null;
      if (!group) invite = null;
      return '✅ 已取消待确认操作。';
    }
    if (!group && command === '绑定群') {
      invite = challenge();
      return ['🔐 绑定群聊', '请在 2 分钟内于目标群 @机器人 发送', '绑定群 ' + invite.code,
        '', '绑定后该群成员都可以 @机器人 查询和提问。', '群内回复对所有人可见，请勿转发口令。'].join('\n');
    }
    if (!group && command === '解绑群') {
      update({ group: null, member: null });
      return '✅ 群聊控制已关闭。';
    }
    const lookup = /^([\p{L}\p{N}]{1,32})\s*(多空比|持仓分布|清算地图|清算热力图|巨鲸|挂单|市场分析)$/u.exec(command);
    if (lookup && !/分析|查看|帮我|查询|解释|比较|回测|一下|看看|的$/.test(lookup[1])) {
      try {
        const report = await market(lookup[1], lookup[2], { structured: true });
        return formatAssistant(typeof report === 'string' ? { facts: [report] } :
          { facts: [report.facts], setups: [report.setup] });
      } catch { return '⚠️ 市场数据查询失败，请检查币种或稍后重试。'; }
    }
    const action = /^(暂停|恢复)(交易|模拟盘|机器人)?$/.exec(command)?.[1];
    const confirm = /^确认\s*(\d{8})$/.exec(command);
    if (!action && !confirm && !['状态', '持仓', '收益', '策略', '行情', '风控'].includes(command)) {
      if (!command || /^(帮助|菜单|help|实盘|确认|绑定|解绑|取消)/i.test(command)) return help;
      if (command.length > 300) return '⚠️ 请将问题控制在 300 字以内。';
      try { return await ask(sessionFor(group, sender), command); }
      catch { return '⚠️ 量化助手暂时不可用，请检查本机服务。仍可发送「帮助」查看固定指令。'; }
    }
    if (confirm && (!current(pending) || pending.group !== group || pending.sender !== sender || pending.code !== confirm[1])) {
      return '⚠️ 确认码无效或已过期，请在原会话重新发起。';
    }
    const state = await robot();
    if (!active) return;
    if (action) {
      pending = null;
      if ((action === '恢复') === state.running) return state.running ? '▶️ 模拟盘已运行。' : '⏸️ 模拟盘已暂停。';
      if (action === '恢复' && resumeBlock(state, now())) return '⚠️ ' + resumeBlock(state, now());
      if (action === '恢复' && !state.lastScan) return '⚠️ 请先在本机控制台启动模拟盘并完成首次扫描。';
      pending = { ...challenge(), action, group, sender, settings: JSON.stringify(state.settings) };
      const impact = action === '暂停' ? '将停止扫描并保留模拟仓位。' :
        state.risk?.halted ? '将解除熔断并恢复扫描。触及回撤上限时会以当前权益重新计算回撤。' :
          '将沿用当前账本和策略恢复扫描。';
      return ['🔐 确认' + action + '模拟盘', impact, '', '请在 2 分钟内于原会话回复', '确认 ' + pending.code, '或发送「取消」'].join('\n');
    }
    if (!confirm) return describe(command, state);
    const item = pending;
    pending = null;
    const resume = item.action === '恢复';
    if (!current(item) || state.running === resume || JSON.stringify(state.settings) !== item.settings) {
      return '⚠️ 确认已过期或模拟盘已改变，未执行。';
    }
    if (resume && state.busy) return '⏳ 上次扫描尚未结束，请稍后重新发起。';
    const result = await robot(resume ? '/start' : '/pause', resume ? state.settings : undefined);
    return result.running ? '▶️ 模拟盘已恢复。' : '⏸️ 模拟盘已暂停，保留模拟仓位。';
  }

  async function handle(type, data, reply) {
    if (!active || !['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE'].includes(type) ||
        !data?.id || typeof data.id !== 'string' || data.author?.bot) return;
    if (data.attachments != null && !Array.isArray(data.attachments)) return;
    const hasFiles = Boolean(data.attachments?.length);
    const age = now() - Date.parse(data.timestamp);
    if (!Number.isFinite(age) || age > 120000 || age < -30000) return;
    const isGroup = type !== 'C2C_MESSAGE_CREATE';
    const group = isGroup ? data.group_openid : null;
    const sender = isGroup ? data.author?.member_openid : data.author?.user_openid;
    if (!validId(sender) || (isGroup && !validId(group))) return;
    const allowed = group ? group === binding.group : sender === binding.owner;
    const passive = type === 'GROUP_MESSAGE_CREATE' && !mentionedBot(data, binding.appId);
    if (hasFiles) {
      if (!allowed) return;
    } else {
      if (passive || typeof data.content !== 'string') return;
      const quotedExit = data.message_reference?.message_id && needsPosition(normalizeCommand(data.content));
      if ((data.message_type ?? 0) !== 0 && !imageRequest(data.content) && !quotedExit) return;
    }
    const command = hasFiles ? '' : normalizeCommand(data.content);
    const pair = !group && !binding.owner && current(pairing) && command === '绑定 ' + pairing.code;
    const join = group && current(invite) && command === '绑定群 ' + invite.code;
    const bindAttempt = group && !binding.group && /^绑定群(?: \d{8})?$/.test(command);
    if (!allowed && !pair && !join && !bindAttempt) return;

    for (const [key, expiry] of seen) if (expiry <= now()) seen.delete(key);
    const key = JSON.stringify([group, sender, data.id]);
    if (passive) {
      // A later GROUP_AT event with the same id must still be able to request OCR.
      if (!seen.has(key) && !seen.has('image:' + key)) {
        seen.set('image:' + key, now() + 180000);
        holdings.remember(group, sender, data);
      }
      return;
    }
    if (seen.has(key)) return;
    seen.set(key, now() + 180000);
    const target = { group, sender, id: data.id };
    let finished = false, thinking;
    const timer = thinkMs > 0 ? setTimeout(() => {
      if (finished || !active) return;
      thinking = Promise.resolve(reply(target, '💭 思考中，请稍等…')).catch(() => {});
    }, thinkMs) : null;
    let text;
    try {
      if (hasFiles) {
        text = await holdings.image(data.attachments, group, sender, normalizeCommand(data.content));
      } else if (pair) {
        update({ owner: sender });
        text = '✅ 已绑定本人。发送「状态」查看模拟盘。';
      } else if (join) {
        update({ group, member: sender });
        text = '✅ 群聊已绑定。群成员都可以 @机器人 查询、提问，群内回复对所有人可见。';
      } else if (bindAttempt && !allowed) {
        text = current(invite)
          ? '口令不正确。请发送私聊返回的完整「绑定群 8位数字」，不要带引号。'
          : '请先私聊发送「绑定群」，再在 2 分钟内于本群 @机器人 发送返回的完整口令。';
      } else {
        text = await execute(command, group, sender, data.message_reference);
      }
    } catch {
      text = '⚠️ 操作结果未确认，请检查本机模拟盘和 QQ 连接页。';
    }
    finished = true;
    clearTimeout(timer);
    if (thinking) await thinking;
    if (active && text) await reply(target, text);
  }

  return {
    pair() {
      if (!binding.owner && !current(pairing)) pairing = challenge();
      return pairing?.code;
    },
    receive(...args) {
      const result = queue.then(() => handle(...args));
      queue = result.catch(() => {});
      return result;
    },
    stop() { active = false; holdings.clear(); }
  };
}

module.exports = { createCommands, paper, validId };
