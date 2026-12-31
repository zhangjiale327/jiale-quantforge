'use strict';

const riskDefaults = {
  daily: { maxLossUsdt: 100, maxHoldMinutes: 1440, dailyLossLimitUsdt: 500, maxDrawdownPct: 10 },
  scalp: { maxLossUsdt: 1, maxHoldMinutes: 240, dailyLossLimitUsdt: 5, maxDrawdownPct: 10 }
};

const utcDay = time => new Date(time).toISOString().slice(0, 10);
const reached = (loss, limit) => limit > 0 && loss > 0 && loss >= limit * (1 - 1e-10);

function totalEquity(state) {
  if (state.portfolio) return state.portfolio.equity;
  return state.settings.symbols.reduce((sum, symbol) =>
    sum + (state.positions[symbol]?.account.equity ?? state.settings.capital), 0);
}

function initialRisk(equity, time = Date.now()) {
  return {
    day: utcDay(time), dayStartEquity: equity, peakEquity: equity, lastEquity: equity,
    dailyLoss: 0, drawdownPct: 0, halted: false, reason: '', haltedAt: null, pending: []
  };
}

function updateRisk(previous, equity, time) {
  const day = utcDay(time);
  // 用跨日之前的最后一次权益作基准，保留新一天首轮的盈亏和资金费。
  const dayStartEquity = previous.day === day ? previous.dayStartEquity : previous.lastEquity;
  const peakEquity = Math.max(previous.peakEquity, equity);
  return {
    ...previous, day, dayStartEquity, peakEquity, lastEquity: equity,
    dailyLoss: Math.max(0, dayStartEquity - equity),
    drawdownPct: peakEquity > 0 ? (peakEquity - equity) / peakEquity * 100 : 0
  };
}

function limitReason(risk, settings) {
  if (reached(risk.dailyLoss, settings.dailyLossLimitUsdt)) {
    return { code: 'daily_loss', message: '单日亏损达到 ' + settings.dailyLossLimitUsdt + ' USDT 上限' };
  }
  if (reached(risk.drawdownPct, settings.maxDrawdownPct)) {
    return { code: 'drawdown', message: '总权益回撤达到 ' + settings.maxDrawdownPct + '% 上限' };
  }
  return null;
}

// 账户先结算资金费。按实际平仓方向估算滑点和手续费，与撮合引擎一致。
function estimatedNet(position, quote, settings) {
  const { units, walletBalance, entryPrice } = position.account;
  const exit = quote.price * (1 - Math.sign(units) * settings.slippage / 10000);
  const fee = Math.abs(units) * exit * settings.fee / 10000;
  const start = position.tradeStartEquity ?? position.allocation ?? walletBalance;
  return walletBalance + units * (exit - entryPrice) - fee - start;
}

function positionRisk(position, quote, settings) {
  if (!position.account.units) return null;
  const loss = -estimatedNet(position, quote, settings);
  if (reached(loss, settings.maxLossUsdt)) {
    return { code: 'max_loss', message: '单笔预计亏损 ' + loss.toFixed(2) + ' USDT，达到 ' + settings.maxLossUsdt + ' USDT 上限' };
  }
  if (settings.maxHoldMinutes > 0 && quote.time - position.openedAt >= settings.maxHoldMinutes * 60000) {
    return { code: 'max_hold', message: '最长持仓时间达到 ' + settings.maxHoldMinutes + ' 分钟' };
  }
  return null;
}

// 开仓前以及每笔成交后检查组合。熔断时仅处理有新报价的仓位，余下仓位下一轮重试。
function portfolioGuard(state, time) {
  let risk = updateRisk(state.risk || initialRisk(totalEquity(state), time), totalEquity(state), time);
  let reason = risk.halted ? { code: risk.code, message: risk.reason } : limitReason(risk, state.settings);
  function check(equity) {
    risk = updateRisk(risk, equity, time);
    reason ||= limitReason(risk, state.settings);
    return reason;
  }
  function finish(updated, events) {
    const equity = totalEquity(updated);
    risk = updateRisk(risk, equity, time);
    if (reason) {
      const pending = Object.keys(updated.positions).filter(s => updated.positions[s]?.account.units);
      if (!risk.halted) {
        events.push({ type: 'risk', risk: reason.code, symbol: '组合', time, equity,
          message: '风控熔断 · ' + reason.message + '，已暂停开仓' +
            (pending.length ? '，等待行情平仓 ' + pending.join('、') : '') });
      }
      if (!risk.halted && reason.code === 'daily_loss') risk.triggerLimit = state.settings.dailyLossLimitUsdt;
      risk = { ...risk, halted: true, code: reason.code, reason: reason.message, haltedAt: risk.haltedAt ?? time, pending };
      updated.running = false;
    }
    return { ...updated, risk, lastScan: time, events: [...events.reverse(), ...state.events].slice(0, 500) };
  }
  return { check, finish };
}

function resumeBlock({ settings, risk }, time = Date.now()) {
  if (!risk?.halted) return '';
  if (risk.pending?.length) return '风控平仓尚未完成，正在等待行情恢复。';
  if (risk.day === utcDay(time) && settings.dailyLossLimitUsdt > 0 &&
      (reached(risk.dailyLoss, settings.dailyLossLimitUsdt) ||
        (risk.code === 'daily_loss' && utcDay(risk.haltedAt) === risk.day && settings.dailyLossLimitUsdt <= risk.triggerLimit))) {
    return '已达到单日亏损上限，下一个北京时间 08:00 后可手动恢复。';
  }
  return '';
}

function riskSummary({ settings, risk }) {
  const limit = (value, unit) => value ? value + unit : '关闭';
  const lines = [
    '单笔最大亏损 ' + limit(settings.maxLossUsdt, ' USDT') + ' · 最长持仓 ' + limit(settings.maxHoldMinutes, ' 分钟'),
    '单日亏损上限 ' + limit(settings.dailyLossLimitUsdt, ' USDT') + ' · 总权益回撤上限 ' + limit(settings.maxDrawdownPct, '%')
  ];
  if (risk) lines.push(risk.day + ' UTC 亏损 ' + risk.dailyLoss.toFixed(2) + ' USDT · 当前回撤 ' + risk.drawdownPct.toFixed(2) + '%');
  if (risk?.halted) lines.push('⚠️ 风控已熔断 · ' + risk.reason);
  if (risk?.pending?.length) lines.push('等待行情平仓 · ' + risk.pending.join('、'));
  return lines;
}

module.exports = { riskDefaults, totalEquity, initialRisk, updateRisk, limitReason, estimatedNet, positionRisk, portfolioGuard, riskSummary, resumeBlock };
