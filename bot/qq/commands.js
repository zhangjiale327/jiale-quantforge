'use strict';

const { randomInt, createHmac } = require('node:crypto');
const { createPositionReview, imageRequest } = require('./position');
const { createLocalQuery } = require('./market');
const { formatAssistant, help } = require('./format');
const { riskSummary, resumeBlock } = require('../risk');
const local = 'http://127.0.0.1:8768';
const pin = () => String(randomInt(10000000, 100000000));
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);

function mentionedBot(data, appId) {
  const content = String(data.content || '');
  return (Array.isArray(data.mentions) && data.mentions.some(item => item?.is_you === true)) ||
    (appId && (content.includes('<@' + appId + '>') || content.includes('<@!' + appId + '>')));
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
  const { running, settings, positions, lastScan, errors } = state;
  const strategy = { ai_scalp: 'AI 短线（2U止盈与风控）', sma: '双均线', breakout: '通道突破', hold: '开仓持有', custom: settings.definition?.name };
  const title = (running ? '🟢' : '⏸️') + ' 模拟盘' + command + ' · ' + (running ? '运行中' : '已暂停');
  const stamp = lastScan ? '最近扫描 ' + new Date(lastScan).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false
  }) + '（北京时间）' : '尚无扫描记录';
  const lines = [title, stamp];
  if (Object.keys(errors).length) lines.push('⚠️ 扫描异常，以下可能包含旧快照。');
  lines.push('');
  if (command === '风控') return [...lines, ...riskSummary(state)].join('\n');
  if (command === '状态' || command === '策略') {
    lines.push(strategy[settings.strategy] + ' · ' + settings.leverage + ' 倍', settings.symbols.join('、'));
    if (command === '策略') {
      if (['sma', 'breakout'].includes(settings.strategy)) lines.push('周期 ' + settings.fast + ' / ' + settings.slow);
      lines.push(state.portfolio
        ? '单笔上限 ' + settings.exposure + '%\n共享初始资金 ' + settings.capital + ' USDT\n净盈利 2U 止盈'
        : '保证金预算 ' + settings.exposure + '% · 单币初始资金 ' + settings.capital + ' USDT');
    }
    if (command === '策略' || state.risk?.halted) lines.push('', '🛡️ 风控', ...riskSummary(state));
  } else {
    for (const symbol of settings.symbols) {
      const position = positions[symbol];
      if (!position) { lines.push(symbol + ' 暂无快照'); continue; }
      const { account, price, changePct } = position;
      const holding = account.liquidated ? '已强平' : !account.units ? '空仓' :
        (account.units > 0 ? '多 ' : '空 ') + Math.abs(account.units);
      const profit = state.portfolio
        ? (position.realized || 0) + account.equity - (position.allocation || 0)
        : account.equity - settings.capital;
      const info = {
        '持仓': holding + ' · 权益 ' + account.equity.toFixed(2) + ' USDT',
        '行情': price + ' USDT · 24h ' + changePct.toFixed(2) + '%',
        '收益': profit.toFixed(2) + ' USDT（' + (profit / settings.capital * 100).toFixed(2) + '%）'
      };
      lines.push(symbol + '　' + info[command]);
    }
  }
  if (state.portfolio) lines.push('', '💰 共享账户 · USDT',
    '总权益　' + state.portfolio.equity.toFixed(2), '可用　　' + state.portfolio.cash.toFixed(2),
    '累计盈亏　' + (state.portfolio.equity - settings.capital).toFixed(2));
  return lines.join('\n');
}

async function chat(session, question) {
  const response = await fetch(local + '/api/assistant', {
    method: 'POST', headers: { Origin: local, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, question }), signal: AbortSignal.timeout(175000), redirect: 'error'
  });
  if (!response.ok) throw new Error('助手不可用');
  return formatAssistant(await response.json());
}

function createCommands(binding, save, { robot = paper, now = Date.now, code = pin, market = createLocalQuery(), ask = chat, positionOptions } = {}) {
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
      return '已取消待确认操作。';
    }
    if (!group && command === '绑定群') {
      invite = challenge();
      return '2 分钟内在目标群 @机器人 发送「绑定群 ' + invite.code +
        '」。仅该群发送口令的账号可以操作，群内所有人可见回复。请勿转发口令。';
    }
    if (!group && command === '解绑群') {
      update({ group: null, member: null });
      return '群聊控制已关闭。';
    }
    const lookup = /^([\p{L}\p{N}]{1,32})\s*(多空比|持仓分布|清算地图|清算热力图|巨鲸|挂单|市场分析)$/u.exec(command);
    if (lookup && !/分析|查看|帮我|查询|解释|比较|回测|一下|看看|的$/.test(lookup[1])) {
      try {
        const report = await market(lookup[1], lookup[2], { structured: true });
        return formatAssistant(typeof report === 'string' ? { facts: [report] } :
          { facts: [report.facts], setups: [report.setup] });
      } catch { return '市场数据查询失败，请检查币种或稍后重试。'; }
    }
    const action = /^(暂停|恢复)(交易|模拟盘|机器人)?$/.exec(command)?.[1];
    const confirm = /^确认\s*(\d{8})$/.exec(command);
    if (!action && !confirm && !['状态', '持仓', '收益', '策略', '行情', '风控'].includes(command)) {
      if (group || !command || /^(帮助|菜单|help|实盘|确认|绑定|解绑|取消)/i.test(command)) return help;
      if (command.length > 300) return '请将问题控制在 300 字以内。';
      try { return await ask(sessionFor(group, sender), command); }
      catch { return '量化助手暂时不可用，请检查本机服务。仍可发送「帮助」查看固定指令。'; }
    }
    if (confirm && (!current(pending) || pending.group !== group || pending.code !== confirm[1])) {
      return '确认码无效或已过期，请在原会话重新发起。';
    }
    const state = await robot();
    if (!active) return;
    if (action) {
      pending = null;
      if ((action === '恢复') === state.running) return state.running ? '模拟盘已运行。' : '模拟盘已暂停。';
      if (action === '恢复' && resumeBlock(state, now())) return resumeBlock(state, now());
      if (action === '恢复' && !state.lastScan) return '请先在本机控制台启动模拟盘并完成首次扫描。';
      pending = { ...challenge(), action, group, settings: JSON.stringify(state.settings) };
      const impact = action === '暂停' ? '将停止扫描并保留模拟仓位。' :
        state.risk?.halted ? '将解除熔断并恢复扫描。触及回撤上限时会以当前权益重新计算回撤。' :
          '将沿用当前账本和策略恢复扫描。';
      return ['🔐 确认' + action + '模拟盘', impact, '', '请在 2 分钟内原会话回复', '确认 ' + pending.code, '或发送「取消」'].join('\n');
    }
    if (!confirm) return describe(command, state);
    const item = pending;
    pending = null;
    const resume = item.action === '恢复';
    if (!current(item) || state.running === resume || JSON.stringify(state.settings) !== item.settings) {
      return '确认已过期或模拟盘已改变，未执行。';
    }
    if (resume && state.busy) return '上次扫描尚未结束，请稍后重新发起。';
    const result = await robot(resume ? '/start' : '/pause', resume ? state.settings : undefined);
    return result.running ? '模拟盘已恢复。' : '模拟盘已暂停，保留模拟仓位。';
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
    const allowed = group ? group === binding.group && sender === binding.member : sender === binding.owner;
    const passive = type === 'GROUP_MESSAGE_CREATE' && !mentionedBot(data, binding.appId);
    if (hasFiles) {
      if (!allowed) return;
    } else {
      if (passive || typeof data.content !== 'string') return;
      if ((data.message_type ?? 0) !== 0 && !imageRequest(data.content)) return;
    }
    const command = hasFiles ? '' : data.content.replace(/<@!?[^>\s]+>/g, ' ').trim().replace(/^\/\s*/, '');
    const pair = !group && !binding.owner && current(pairing) && command === '绑定 ' + pairing.code;
    const join = group && current(invite) && command === '绑定群 ' + invite.code;
    if (!allowed && !pair && !join) return;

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
    let text;
    try {
      if (hasFiles) {
        text = await holdings.image(data.attachments, group, sender, data.content);
      } else if (pair) {
        update({ owner: sender });
        text = '已绑定本人。发送「状态」查看模拟盘。';
      } else if (join) {
        update({ group, member: sender });
        text = '群聊已绑定。只有绑定人可用指令，群内回复对所有人可见。';
      } else {
        text = await execute(command, group, sender, data.message_reference);
      }
    } catch {
      text = '操作结果未确认，请检查本机模拟盘和 QQ 连接页。';
    }
    if (active && text) await reply({ group, sender, id: data.id }, text);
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
