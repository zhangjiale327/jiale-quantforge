'use strict';

const { estimatedNet } = require('./risk.js');
const profitTarget = 2;

const money = n => Number(n).toFixed(2);
const qty = n => Number(n.toPrecision(8)).toString();
const px = n => {
  const value = Number(n);
  if (!Number.isFinite(value)) return String(n ?? '');
  if (Math.abs(value) >= 1000) return value.toFixed(2);
  if (Math.abs(value) >= 1) return String(Number(value.toFixed(4)));
  return String(Number(value.toPrecision(6)));
};

function sideName(units) {
  return units > 0 ? '做多' : units < 0 ? '做空' : '空仓';
}

function closeName(action) {
  if (action === 'close_long' || action === 'liquidate_long') return '平多';
  if (action === 'close_short' || action === 'liquidate_short') return '平空';
  return '平仓';
}

function priceForNet(position, quote, settings, target) {
  const units = position.account.units;
  if (!units) return null;
  const side = Math.sign(units);
  let low = quote.price * 0.2;
  let high = quote.price * 5;
  for (let i = 0; i < 48; i++) {
    const mid = (low + high) / 2;
    const net = estimatedNet(position, { ...quote, price: mid, mark: mid }, settings);
    if (side > 0 ? net < target : net >= target) low = mid;
    else high = mid;
  }
  return (low + high) / 2;
}

function levels(position, quote, settings) {
  if (!position?.account?.units) return { takeProfit: null, stopLoss: null, takeProfitNote: '', stopLossNote: '' };
  const entry = position.account.entryPrice;
  const side = Math.sign(position.account.units);
  const definition = settings.definition;
  let takeProfit = null, stopLoss = null, takeProfitNote = '', stopLossNote = '';
  if (settings.strategy === 'ai_scalp') {
    takeProfit = priceForNet(position, quote, settings, profitTarget);
    takeProfitNote = '净盈利 ' + profitTarget + ' USDT';
    if (settings.maxLossUsdt > 0) {
      stopLoss = priceForNet(position, quote, settings, -settings.maxLossUsdt);
      stopLossNote = '单笔亏损 ' + settings.maxLossUsdt + ' USDT';
    }
  } else {
    if (definition?.takeProfit) {
      takeProfit = entry * (1 + side * definition.takeProfit / 100);
      takeProfitNote = definition.takeProfit + '%';
    }
    if (definition?.stopLoss) {
      stopLoss = entry * (1 - side * definition.stopLoss / 100);
      stopLossNote = definition.stopLoss + '%';
    } else if (settings.maxLossUsdt > 0) {
      stopLoss = priceForNet(position, quote, settings, -settings.maxLossUsdt);
      stopLossNote = '单笔亏损 ' + settings.maxLossUsdt + ' USDT';
    }
  }
  return { takeProfit, stopLoss, takeProfitNote, stopLossNote };
}

function isTradeEvent(event) {
  return event && (event.type === 'fill' || event.type === 'liquidation') && event.trade;
}

function formatTradeNotice(event) {
  const trade = event.trade;
  const opening = trade.action.startsWith('open_');
  const side = trade.action.endsWith('long') ? '多' : '空';
  const stamp = new Date(event.time).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const blocks = [
    (opening ? '🟢 QuantForge · 模拟开仓' : '🔵 QuantForge · 模拟平仓') +
      '\n🪙 ' + event.symbol + ' · ' + (opening ? '开' + side : closeName(trade.action)),
    ['📌 方向　　' + (opening ? sideName(side === '多' ? 1 : -1) : '平' + side),
      '📦 仓位　　' + qty(trade.units),
      opening ? '💵 成交价　' + px(trade.price) + ' USDT' : '',
      event.allocation ? '💰 保证金　' + money(event.allocation) + ' USDT' : ''
    ].filter(Boolean).join('\n')
  ];
  if (opening) {
    blocks.push('📝 开仓依据\n' + (event.reason || event.message));
    const exits = [];
    if (event.takeProfit) exits.push('🎯 止盈　　' + px(event.takeProfit) + ' USDT' + (event.takeProfitNote ? '\n　　' + event.takeProfitNote : ''));
    if (event.stopLoss) exits.push('🛑 止损　　' + px(event.stopLoss) + ' USDT' + (event.stopLossNote ? '\n　　' + event.stopLossNote : ''));
    else exits.push('🛑 止损　　按策略反向信号或风控平仓');
    blocks.push(exits.join('\n'));
  } else {
    const result = [];
    if (event.entryPrice) result.push('📥 开仓价　' + px(event.entryPrice) + ' USDT');
    result.push('📤 平仓价　' + px(trade.price) + ' USDT');
    if (Number.isFinite(event.pnl)) {
      result.push((event.pnl >= 0 ? '💚 盈利　　+' : '❤️ 亏损　　') + money(Math.abs(event.pnl)) + ' USDT');
    }
    blocks.push(result.join('\n'));
    blocks.push('📝 平仓原因\n' + (event.reason || event.message));
    if (Number.isFinite(event.equity)) blocks.push('🏦 账户权益　' + money(event.equity) + ' USDT');
  }
  blocks.push('⏱ ' + stamp + '（北京时间）\nℹ️ 仅模拟盘，未下真实订单。');
  return blocks.join('\n\n');
}

function tradeNotices(events) {
  return (events || []).filter(isTradeEvent).map(formatTradeNotice);
}

module.exports = { levels, isTradeEvent, formatTradeNotice, tradeNotices, priceForNet };
