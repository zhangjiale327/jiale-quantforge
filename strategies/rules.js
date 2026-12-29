'use strict';

const StrategyRules = (() => {
  // 编辑器和回测共用参数约束，保存文件中只存数值和已知的规则标识。
  const period = { label: '周期', min: 1, max: 500, initial: 20 };
  const pair = {
    fast: { ...period, label: '快线' },
    slow: { ...period, label: '慢线', initial: 60 }
  };
  const indicators = {
    rsi: {
      label: 'RSI 相对强弱',
      fields: {
        period: { ...period, min: 2, initial: 14 },
        value: { label: '阈值', min: 0, max: 100, initial: 30, step: 'any' }
      },
      describe: rule => [`RSI(${rule.period})`, rule.value]
    },
    macd: {
      label: 'MACD 双线',
      fields: {
        fast: { ...pair.fast, initial: 12 },
        slow: { ...pair.slow, initial: 26 },
        signal: { ...period, label: '信号线', min: 2, initial: 9 }
      },
      describe: rule => [`DIF(${rule.fast}, ${rule.slow})`, `DEA(${rule.signal})`]
    },
    sma: {
      label: '双均线 MA', fields: pair,
      describe: rule => [`MA${rule.fast}`, `MA${rule.slow}`]
    },
    ema: {
      label: '指数双均线 EMA', fields: pair,
      describe: rule => [`EMA${rule.fast}`, `EMA${rule.slow}`]
    },
    priceSma: {
      label: '收盘价与 MA', fields: { period },
      describe: rule => ['收盘价', `MA${rule.period}`]
    },
    priceEma: {
      label: '收盘价与 EMA', fields: { period },
      describe: rule => ['收盘价', `EMA${rule.period}`]
    },
    high: {
      label: '收盘价与前高', fields: { period },
      describe: rule => ['收盘价', `此前 ${rule.period} 日最高价`]
    },
    low: {
      label: '收盘价与前低', fields: { period },
      describe: rule => ['收盘价', `此前 ${rule.period} 日最低价`]
    }
  };
  const operators = { gt: '高于', lt: '低于', gte: '高于或等于', lte: '低于或等于', up: '上穿', down: '下穿' };
  const maxRules = 8;

  function describeGroup(group) {
    return group.rules.map(rule => {
      const [left, right] = indicators[rule.indicator].describe(rule);
      return `${left} ${operators[rule.operator]} ${right}`;
    }).join(group.match === 'all' ? ' 且 ' : ' 或 ');
  }

  function validate(definition) {
    if (typeof definition?.name !== 'string' || !definition.name.trim() || definition.name.length > 40) {
      throw new Error('请填写 1 至 40 个字符的策略名称。');
    }
    const groups = [['entry', '买入'], ['exit', '卖出']];
    if (definition.shortEntry || definition.shortExit) {
      groups.push(['shortEntry', '开空'], ['shortExit', '平空']);
    }
    for (const [side, label] of groups) {
      const group = definition[side];
      if (!['all', 'any'].includes(group?.match) || !Array.isArray(group.rules) ||
          !group.rules.length || group.rules.length > maxRules) {
        throw new Error(`请选择${label}逻辑并设置 1 至 ${maxRules} 条条件。`);
      }
      for (const rule of group.rules) {
        if (!Object.hasOwn(indicators, rule?.indicator) || !Object.hasOwn(operators, rule.operator)) {
          throw new Error(`请检查${label}指标和比较方式。`);
        }
        const indicator = indicators[rule.indicator];
        for (const [key, field] of Object.entries(indicator.fields)) {
          const value = rule[key];
          if (!Number.isFinite(value) || value < field.min || value > field.max ||
              (field.step !== 'any' && !Number.isInteger(value))) {
            throw new Error(`${label}条件中，${indicator.label}的${field.label}须在 ${field.min} 至 ${field.max} 之间。`);
          }
        }
        if (indicator.fields.fast && rule.fast >= rule.slow) {
          throw new Error(`${label}条件中，快线周期须小于慢线周期。`);
        }
      }
    }
    const { exposure, takeProfit, stopLoss } = definition;
    if (!Number.isFinite(exposure) || exposure < 0.0001 || exposure > 100) {
      throw new Error('入场仓位须在 0.0001% 至 100% 之间。');
    }
    if (!Number.isFinite(takeProfit) || takeProfit < 0 || !Number.isFinite(stopLoss) || stopLoss < 0 || stopLoss >= 100) {
      throw new Error('止盈、止损须为非负数，止损须小于 100%。');
    }
  }

  // 均值作为 EMA 初始值，跳过 MACD 慢线尚未完成预热的日期。
  function movingAverage(values, period, exponential) {
    const output = Array(values.length).fill(null);
    const first = values.findIndex(Number.isFinite);
    if (first < 0) return output;
    let sum = 0;
    for (let i = first; i < values.length; i++) {
      const length = i - first + 1;
      if (exponential && length > period) {
        output[i] = output[i - 1] + (values[i] - output[i - 1]) * 2 / (period + 1);
      } else {
        sum += values[i];
        if (length > period) sum -= values[i - period];
        if (length >= period) output[i] = sum / period;
      }
    }
    return output;
  }

  function rsi(prices, period) {
    const values = Array(prices.length).fill(null);
    let gain = 0, loss = 0;
    for (let i = 1; i < prices.length; i++) {
      const difference = prices[i] - prices[i - 1];
      const increase = Math.max(0, difference);
      const decrease = Math.max(0, -difference);
      if (i <= period) {
        gain += increase / period;
        loss += decrease / period;
        if (i < period) continue;
      } else {
        gain = (gain * (period - 1) + increase) / period;
        loss = (loss * (period - 1) + decrease) / period;
      }
      values[i] = gain + loss === 0 ? 50 : 100 * (gain / (gain + loss));
    }
    return values;
  }

  function previousExtreme(bars, key, period) {
    const high = key === 'high';
    const values = Array(bars.length).fill(null);
    // 单调队列在加入当日数据之前读出前 N 日极值。
    const queue = [];
    let head = 0;
    for (let i = 0; i < bars.length; i++) {
      if (i >= period) values[i] = bars[queue[head]][key];
      if (queue[head] === i - period) head++;
      while (head < queue.length) {
        const tail = bars[queue[queue.length - 1]][key];
        if (high ? tail > bars[i][key] : tail < bars[i][key]) break;
        queue.pop();
      }
      queue.push(i);
    }
    return values;
  }

  function compare(left, right, operator, i) {
    if (!Number.isFinite(left[i]) || !Number.isFinite(right[i])) return false;
    switch (operator) {
      case 'gt': return left[i] > right[i];
      case 'lt': return left[i] < right[i];
      case 'gte': return left[i] >= right[i];
      case 'lte': return left[i] <= right[i];
    }
    if (!Number.isFinite(left[i - 1]) || !Number.isFinite(right[i - 1])) return false;
    if (operator === 'up') return left[i - 1] <= right[i - 1] && left[i] > right[i];
    return left[i - 1] >= right[i - 1] && left[i] < right[i];
  }

  function compile(bars, definition, direction = 'long') {
    const prices = bars.map(bar => bar.close);
    const cache = new Map();
    function series(key, calculate) {
      if (!cache.has(key)) cache.set(key, calculate());
      return cache.get(key);
    }
    function average(period, exponential) {
      return series(`avg-${period}-${exponential}`, () => movingAverage(prices, period, exponential));
    }
    function operands({ indicator, period, value, fast, slow, signal }) {
      switch (indicator) {
        case 'sma': return [average(fast, false), average(slow, false)];
        case 'ema': return [average(fast, true), average(slow, true)];
        case 'priceSma': return [prices, average(period, false)];
        case 'priceEma': return [prices, average(period, true)];
        case 'high':
        case 'low':
          return [prices, series(`${indicator}-${period}`, () => previousExtreme(bars, indicator, period))];
        case 'rsi':
          return [series(`rsi-${period}`, () => rsi(prices, period)), Array(prices.length).fill(value)];
        case 'macd': {
          const dif = series(`dif-${fast}-${slow}`, () => {
            const short = average(fast, true);
            return average(slow, true).map((price, i) => price === null ? null : short[i] - price);
          });
          return [dif, series(`dea-${fast}-${slow}-${signal}`, () => movingAverage(dif, signal, true))];
        }
      }
    }
    function groupSignal(group) {
      const conditions = group.rules.map(rule => {
        const [left, right] = operands(rule);
        return i => compare(left, right, rule.operator, i);
      });
      if (group.match === 'all') return i => conditions.every(test => test(i));
      return i => conditions.some(test => test(i));
    }
    const enter = groupSignal(definition.entry);
    const exit = groupSignal(definition.exit);
    const shortEntry = definition.shortEntry && groupSignal(definition.shortEntry);
    const shortExit = definition.shortExit && groupSignal(definition.shortExit);
    // 多头、空头分别配置退出条件，满足退出后才允许反手。
    return (i, position) => {
      const buy = direction !== 'short' && enter(i);
      const sell = direction !== 'long' && !!shortEntry && shortEntry(i);
      if (position > 0) {
        if (!exit(i)) return 1;
        return sell ? -1 : 0;
      }
      if (position < 0) {
        if (!shortExit(i)) return -1;
        return buy ? 1 : 0;
      }
      if (buy === sell) return 0;
      return buy ? 1 : -1;
    };
  }

  return { indicators, operators, maxRules, describeGroup, validate, compile };
})();

if (typeof module !== 'undefined') module.exports = StrategyRules;
