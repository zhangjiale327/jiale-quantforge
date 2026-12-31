'use strict';

const { createHmac } = require('node:crypto');

function makeChannels(env) {
  const channels = [];
  if (env.DINGTALK_WEBHOOK) {
    const webhook = new URL(env.DINGTALK_WEBHOOK);
    if (webhook.origin !== 'https://oapi.dingtalk.com' || webhook.pathname !== '/robot/send' ||
        !webhook.searchParams.get('access_token')) throw new Error('请检查钉钉群机器人 Webhook 地址。');
    channels.push({
      name: '钉钉',
      async send(text) {
        const url = new URL(webhook);
        if (env.DINGTALK_SECRET) {
          const timestamp = String(Date.now());
          const sign = createHmac('sha256', env.DINGTALK_SECRET)
            .update(timestamp + '\n' + env.DINGTALK_SECRET).digest('base64');
          url.searchParams.set('timestamp', timestamp);
          url.searchParams.set('sign', sign);
        }
        const result = await post(url, { msgtype: 'text', text: { content: text } });
        if (result.errcode !== 0) throw new Error('钉钉未确认发送。');
      }
    });
  }
  if (env.ONEBOT_URL || env.QQ_GROUP_ID) {
    const url = new URL('/send_group_msg', env.ONEBOT_URL);
    if (!['https:', 'http:'].includes(url.protocol) || !/^\d+$/.test(env.QQ_GROUP_ID) ||
        !Number.isSafeInteger(Number(env.QQ_GROUP_ID))) throw new Error('请检查 OneBot 地址和 QQ 群号。');
    channels.push({
      name: 'QQ 群',
      async send(text) {
        const result = await post(url, {
          group_id: Number(env.QQ_GROUP_ID), message: text, auto_escape: true
        }, env.ONEBOT_TOKEN);
        if (result.retcode !== 0) throw new Error('OneBot 未确认发送。');
      }
    });
  }
  return channels;
}

async function post(url, data, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(url, {
    method: 'POST', headers, body: JSON.stringify(data), redirect: 'error', signal: AbortSignal.timeout(8000)
  });
  if (!response.ok) throw new Error('推送失败。');
  return response.json();
}

function notificationText(events) {
  const { isTradeEvent, formatTradeNotice } = require('./trade-notice.js');
  const lines = events.map(event => {
    if (isTradeEvent(event)) return formatTradeNotice(event);
    if (event.type === 'risk' && Number.isFinite(event.equity)) {
      return event.message + ' · 组合权益 ' + event.equity.toFixed(2) + ' USDT';
    }
    const sign = event.changePct > 0 ? '+' : '';
    return `${event.symbol} · ${event.message}\n现价 ${event.price} USDT · 24h ${sign}${event.changePct.toFixed(2)}%`;
  });
  return ['QuantForge · USDT 永续模拟盘', new Date(events[0].time).toISOString(), ...lines].join('\n\n');
}

module.exports = { makeChannels, notificationText };
