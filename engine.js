'use strict';

const QuantEngine = (() => {
  const DAY = 86400000;
  const VERSION = '0.2.0';
  const MAX_ROWS = 30000;
  const STRATEGIES = {
    sma: {
      label: '双均线趋势',
      description: '快均线高于慢均线时持有，低于或等于时退出。',
      fast: ['快线周期', 20],
      slow: ['慢线周期', 60]
    },
    breakout: {
      label: '通道突破',
      description: '收盘突破此前 N 日最高价时买入，跌破此前 M 日最低价时退出。',
      fast: ['退出通道', 20],
      slow: ['入场通道', 55]
    },
    hold: {
      label: '买入持有',
      description: '区间首日开盘建仓，持有至区间结束。'
    }
  };

  function validDate(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(value) &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 10) === value;
  }

  function readCsvRecords(source) {
    const records = [];
    let row = [], field = '', quoted = false, closed = false;
    const endField = () => {
      row.push(field.trim());
      field = '';
      closed = false;
    };
    const endRecord = () => {
      endField();
      records.push(row);
      row = [];
    };
    for (let i = 0; i < source.length; i++) {
      const char = source[i];
      if (quoted) {
        if (char !== '"') field += char;
        else if (source[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else if (char === ',') {
        endField();
      } else if (char === '\r' || char === '\n') {
        endRecord();
        if (char === '\r' && source[i + 1] === '\n') i++;
      } else if (char === '"' && !closed && !field.trim()) {
        field = '';
        quoted = true;
      } else if (char === '"' || (closed && !/\s/.test(char))) {
        throw new Error(`第 ${records.length + 1} 条记录的 CSV 引号格式有误。`);
      } else {
        field += char;
      }
    }
    if (quoted) throw new Error('CSV 存在未闭合的引号。');
    if (row.length || field || closed) endRecord();
    return records;
  }

  function parseCsv(source) {
    const records = readCsvRecords(source.replace(/^\uFEFF/, ''));
    const header = records.shift()?.map(key => key.toLowerCase()) || [];
    const names = ['date', 'open', 'high', 'low', 'close'];
    const indices = names.map(key => header.indexOf(key));
    if (indices.includes(-1) || new Set(header).size !== header.length) {
      throw new Error('CSV 表头需包含 date,open,high,low,close，各列仅出现一次。');
    }
    const seen = new Set();
    const bars = [];
    records.forEach((row, index) => {
      if (row.length === 1 && !row[0]) return;
      const [date, ...rawPrices] = indices.map(i => row[i]);
      const [open, high, low, close] = rawPrices.map(Number);
      const problem = `第 ${index + 2} 条记录`;
      if (row.length !== header.length || !date || !validDate(date)) {
        throw new Error(`${problem}的列数或日期有误，日期格式为 YYYY-MM-DD。`);
      }
      if (rawPrices.some(value => !value || !/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) ||
          [open, high, low, close].some(price => !Number.isFinite(price) || price < 1e-8 || price > 1e12) ||
          low > Math.min(open, close) || high < Math.max(open, close)) {
        throw new Error(`${problem}的 OHLC 价格有误，请检查正数范围和高低价关系。`);
      }
      if (seen.has(date)) throw new Error(`日期 ${date} 重复，请导入单标的数据。`);
      seen.add(date);
      bars.push({ date, open, high, low, close });
    });
    if (bars.length < 2 || bars.length > MAX_ROWS) {
      throw new Error(`CSV 需包含 2 至 ${MAX_ROWS.toLocaleString()} 条行情。`);
    }
    return bars.sort((a, b) => a.date.localeCompare(b.date));
  }

  function demoBars() {
    let seed = 97531;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const bars = [];
    let previous = 100;
    for (let day = Date.UTC(2023, 0, 2); day <= Date.UTC(2025, 11, 31); day += DAY) {
      const timestamp = new Date(day);
      if ([0, 6].includes(timestamp.getUTCDay())) continue;
      const step = bars.length;
      const open = previous * (1 + (random() - 0.5) * 0.011);
      const cycle = 0.0038 * Math.sin(step / 35) + 0.0013 * Math.sin(step / 13);
      const close = open * (1.00045 + cycle + (random() - 0.5) * 0.03);
      const high = Math.max(open, close) * (1 + random() * 0.012);
      const low = Math.min(open, close) * (1 - random() * 0.012);
      bars.push({ date: timestamp.toISOString().slice(0, 10), open, high, low, close });
      previous = close;
    }
    return bars;
  }

  function checkConfig(config) {
    const { strategy, fast, slow, capital, fee, slippage, exposure, lot, start, end, periods } = config;
    if (!Object.hasOwn(STRATEGIES, strategy)) throw new Error('请选择有效的策略。');
    if (!validDate(start) || !validDate(end) || start > end) throw new Error('请填写有效的起止日期。');
    if (!Number.isFinite(capital) || capital < 1 || capital > 1e12) {
      throw new Error('初始资金须在 1 至 1 万亿之间。');
    }
    for (const [value, label] of [[fee, '手续费'], [slippage, '单边滑点']]) {
      if (!Number.isFinite(value) || value < 0 || value > 1000) {
        throw new Error(`${label}须在 0 至 1,000 基点之间。`);
      }
    }
    if (!Number.isFinite(exposure) || exposure <= 0 || exposure > 100) {
      throw new Error('入场目标仓位须大于 0 且不超过 100%。');
    }
    if (!Number.isFinite(lot) || lot < 1e-8 || lot > 1000000 || Number(lot.toFixed(8)) !== lot) {
      throw new Error('下单数量步长须为 0.00000001 至 1,000,000，最多 8 位小数。');
    }
    if (!Number.isInteger(periods) || periods < 1 || periods > 366) throw new Error('年化交易日须为 1 至 366 的整数。');
    if (strategy === 'hold') return;
    if (![fast, slow].every(period => Number.isInteger(period) && period >= 1 && period <= 500) || fast >= slow) {
      throw new Error('策略周期须在 1 至 500 之间，较短周期须小于较长周期。');
    }
  }

  function makeSignal(bars, config) {
    const { strategy, fast, slow } = config;
    if (strategy === 'hold') return () => true;
    if (strategy === 'sma') {
      const sums = [0];
      for (const bar of bars) sums.push(sums[sums.length - 1] + bar.close);
      return (i) => {
        const end = i + 1;
        if (end < slow) return false;
        return (sums[end] - sums[end - fast]) / fast > (sums[end] - sums[end - slow]) / slow;
      };
    }
    return (i, target) => {
      if (i < slow) return false;
      if (target) {
        let floor = Infinity;
        for (let j = i - fast; j < i; j++) floor = Math.min(floor, bars[j].low);
        return bars[i].close >= floor;
      }
      let ceiling = -Infinity;
      for (let j = i - slow; j < i; j++) ceiling = Math.max(ceiling, bars[j].high);
      return bars[i].close > ceiling;
    };
  }

  function makeAccount({ capital, fee, slippage, exposure, lot }) {
    let cash = capital, units = 0;
    const trades = [];
    const feeRate = fee / 10000;
    const slipRate = slippage / 10000;
    const quantityDecimals = lot.toFixed(8).replace(/0+$/, '').split('.')[1].length;
    const quantityScale = 10 ** quantityDecimals;
    const stepUnits = Math.round(lot * quantityScale);
    return {
      trades,
      execute(bar, target, signalDate) {
        if (target === (units > 0)) return;
        const side = target ? 'buy' : 'sell';
        const price = bar.open * (1 + (target ? slipRate : -slipRate));
        let count = units;
        if (target) {
          const budget = cash * exposure / 100;
          const lots = Math.floor(budget / (price * (1 + feeRate)) / lot);
          const quantity = lots * stepUnits;
          if (!Number.isSafeInteger(quantity)) {
            throw new Error('订单数量超过精确计算范围，请调整资金规模或行情价格。');
          }
          count = quantity / quantityScale;
        }
        if (!count) return;
        const notional = price * count;
        const commission = notional * feeRate;
        const cashDelta = target ? -(notional + commission) : notional - commission;
        cash = Math.max(0, cash + cashDelta);
        units = target ? count : 0;
        trades.push({ date: bar.date, signalDate, side, price, units: count, commission, cash });
      },
      mark(close) {
        const equity = cash + units * close;
        if (!Number.isFinite(equity) || equity <= 0) throw new Error('权益超出计算范围，请检查行情价格。');
        return { equity, units };
      }
    };
  }

  function summarize(curve, trades, capital, periods, key) {
    let peak = capital, maxDrawdown = 0, previous = capital;
    let sum = 0, squares = 0;
    for (const point of curve) {
      const equity = point[key];
      const dailyReturn = equity / previous - 1;
      sum += dailyReturn;
      squares += dailyReturn * dailyReturn;
      previous = equity;
      peak = Math.max(peak, equity);
      maxDrawdown = Math.min(maxDrawdown, equity / peak - 1);
    }
    const n = curve.length;
    const variance = Math.max(0, (squares - sum * sum / n) / (n - 1));
    const deviation = Math.sqrt(variance);
    return {
      totalReturn: previous / capital - 1,
      annualReturn: Math.pow(previous / capital, periods / n) - 1,
      maxDrawdown,
      sharpe: deviation > 1e-12 ? sum / n / deviation * Math.sqrt(periods) : null,
      orders: trades.length,
      fees: trades.reduce((total, trade) => total + trade.commission, 0),
      finalEquity: previous
    };
  }

  function run(bars, config) {
    checkConfig(config);
    const first = bars.findIndex(bar => bar.date >= config.start);
    const second = bars[first + 1];
    if (first < 0 || !second || second.date > config.end) {
      throw new Error('所选区间内至少需要两条行情。');
    }
    const algorithm = makeSignal(bars, config);
    const account = makeAccount(config);
    const benchmark = makeAccount(config);
    const curve = [];
    let peak = config.capital;
    let target = config.strategy === 'hold';
    // 区间外行情只用于预热指标。交易信号从区间首日收盘开始。
    for (let i = first; i < bars.length && bars[i].date <= config.end; i++) {
      const bar = bars[i];
      if (config.strategy !== 'hold' || i === first) {
        account.execute(bar, target, i > first ? bars[i - 1].date : null);
      }
      if (i === first) benchmark.execute(bar, true, null);
      const { equity, units } = account.mark(bar.close);
      peak = Math.max(peak, equity);
      curve.push({ date: bar.date, equity, benchmark: benchmark.mark(bar.close).equity, drawdown: equity / peak - 1, units });
      target = algorithm(i, target);
    }
    const metrics = summarize(curve, account.trades, config.capital, config.periods, 'equity');
    const baseline = summarize(curve, benchmark.trades, config.capital, config.periods, 'benchmark');
    for (const report of [metrics, baseline]) {
      if (!Number.isFinite(report.annualReturn)) report.annualReturn = null;
    }
    return { version: VERSION, config: { ...config }, curve, metrics, baseline, trades: account.trades, benchmarkTrades: benchmark.trades };
  }

  return { STRATEGIES, parseCsv, demoBars, run };
})();

if (typeof module !== 'undefined') module.exports = QuantEngine;
