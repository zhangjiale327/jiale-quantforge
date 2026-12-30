'use strict';

const { randomInt, randomUUID } = require('node:crypto');
const { createQuery } = require('./market');
const { entryText } = require('../entry');
const local = 'http://127.0.0.1:8768';
const pin = () => String(randomInt(10000000, 100000000));
const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const help = '模拟盘指令\n状态、持仓、收益、行情、策略\n暂停模拟盘、恢复模拟盘（需确认）、取消\n市场指令示例：BTC 多空比、BTC 持仓分布、BTC 清算地图、ETH 巨鲸、SOL 挂单、BTC 市场分析\n私聊可问「我一共赚了多少」「分析 BTC 的方向和入场区间」「回测 ETH 最近三个月双均线」。发送「清空对话」重置上下文。\n私聊可用「绑定群」「解绑群」。';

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
  const strategy = { ai_scalp: 'AI 短线（2U止盈）', sma: '双均线', breakout: '通道突破', hold: '开仓持有', custom: settings.definition?.name };
  const title = 'QuantForge 模拟盘 · ' + (running ? '运行中' : '已暂停');
  const stamp = lastScan ? '最近扫描 ' + new Date(lastScan).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false
  }) + '（北京时间）' : '尚无扫描记录';
  const lines = [title, stamp];
  if (Object.keys(errors).length) lines.push('扫描异常，以下可能包含旧快照。');
  if (command === '状态' || command === '策略') {
    lines.push(strategy[settings.strategy] + ' · ' + settings.leverage + ' 倍', settings.symbols.join('、'));
    if (command === '策略') {
      if (['sma', 'breakout'].includes(settings.strategy)) lines.push('周期 ' + settings.fast + ' / ' + settings.slow);
      lines.push(state.portfolio
        ? '单笔上限 ' + settings.exposure + '% · 共享初始资金 ' + settings.capital + ' USDT · 净盈利 2U 止盈'
        : '保证金预算 ' + settings.exposure + '% · 单币初始资金 ' + settings.capital + ' USDT');
    }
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
      lines.push(symbol + ' ' + info[command]);
    }
  }
  if (state.portfolio) lines.push('总权益 ' + state.portfolio.equity.toFixed(2) + ' USDT · 可用 ' +
    state.portfolio.cash.toFixed(2) + ' USDT · 累计盈亏 ' + (state.portfolio.equity - settings.capital).toFixed(2) + ' USDT');
  return lines.join('\n');
}

async function chat(session, question) {
  const response = await fetch(local + '/api/assistant', {
    method: 'POST', headers: { Origin: local, 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, question }), signal: AbortSignal.timeout(175000), redirect: 'error'
  });
  if (!response.ok) throw new Error('助手不可用');
  const { facts, analysis, notice, routed, setups = [] } = await response.json();
  const parts = [...setups.map(entryText), ...facts];
  if (analysis) {
    parts.push('AI 解读 · ' + analysis.summary, '风险 · ' + analysis.risk);
    if (analysis.missing) parts.push('缺少信息 · ' + analysis.missing);
  } else if (routed) parts.push('AI 识别问题，结果由本机查询。');
  if (notice) parts.push(notice);
  return parts.join('\n').slice(0, 1800);
}

function createCommands(binding, save, { robot = paper, now = Date.now, code = pin, market = createQuery(), ask = chat } = {}) {
  const session = randomUUID();
  const seen = new Map();
  let pending, invite, pairing;
  let active = true;
  let queue = Promise.resolve();
  const challenge = () => ({ code: code(), until: now() + 120000 });
  const current = item => item && item.until > now();
  function update(changes) {
    const next = { ...binding, ...changes };
    save(next);
    binding = next;
    pending = invite = pairing = null;
  }

  async function execute(command, group) {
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
      try { return await market(lookup[1], lookup[2]); }
      catch { return '市场数据查询失败，请检查币种或稍后重试。'; }
    }
    const action = /^(暂停|恢复)(交易|模拟盘|机器人)?$/.exec(command)?.[1];
    const confirm = /^确认\s*(\d{8})$/.exec(command);
    if (!action && !confirm && !['状态', '持仓', '收益', '策略', '行情'].includes(command)) {
      if (group || !command || /^(帮助|菜单|help|实盘|确认|绑定|解绑|取消)/i.test(command)) return help;
      if (command.length > 300) return '请将问题控制在 300 字以内。';
      try { return await ask(session, command); }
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
      if (action === '恢复' && !state.lastScan) return '请先在本机控制台启动模拟盘并完成首次扫描。';
      pending = { ...challenge(), action, group, settings: JSON.stringify(state.settings) };
      const impact = action === '暂停' ? '将停止扫描并保留模拟仓位。' : '将沿用当前账本和策略恢复扫描。';
      return impact + '2 分钟内在本会话发送「确认 ' + pending.code + '」，或发送「取消」。';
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
    if (!active || !['C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'].includes(type) ||
        !data?.id || typeof data.id !== 'string' || typeof data.content !== 'string' || data.author?.bot ||
        (data.message_type ?? 0) !== 0 || data.attachments?.length) return;
    const age = now() - Date.parse(data.timestamp);
    if (!Number.isFinite(age) || age > 120000 || age < -30000) return;
    const isGroup = type === 'GROUP_AT_MESSAGE_CREATE';
    const group = isGroup ? data.group_openid : null;
    const sender = isGroup ? data.author?.member_openid : data.author?.user_openid;
    if (!validId(sender) || (isGroup && !validId(group))) return;
    const command = data.content.trim().replace(/^\/\s*/, '');
    const pair = !group && !binding.owner && current(pairing) && command === '绑定 ' + pairing.code;
    const join = group && current(invite) && command === '绑定群 ' + invite.code;
    const allowed = group ? group === binding.group && sender === binding.member : sender === binding.owner;
    if (!allowed && !pair && !join) return;

    for (const [key, expiry] of seen) if (expiry <= now()) seen.delete(key);
    const key = JSON.stringify([group, sender, data.id]);
    if (seen.has(key)) return;
    seen.set(key, now() + 180000);
    let text;
    try {
      if (pair) {
        update({ owner: sender });
        text = '已绑定本人。发送「状态」查看模拟盘。';
      } else if (join) {
        update({ group, member: sender });
        text = '群聊已绑定。只有绑定人可用指令，群内回复对所有人可见。';
      } else {
        text = await execute(command, group);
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
    stop() { active = false; }
  };
}

module.exports = { createCommands, paper, validId };
