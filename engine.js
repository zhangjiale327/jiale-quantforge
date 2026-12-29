'use strict';

const QuantEngine = (() => {
  const DAY = 86400000;
  const VERSION = '0.4.0';
  const MAX_ROWS = 30000;
  const inNode = typeof module !== 'undefined' && module.exports;
  const rules = inNode ? require('./strategies/rules') : StrategyRules;
  const STRATEGIES = {
    sma: inNode ? require('./strategies/sma') : SmaStrategy,
    breakout: inNode ? require('./strategies/breakout') : BreakoutStrategy,
    hold: inNode ? require('./strategies/hold') : HoldStrategy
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

  function demoBars(perpetual = false) {
    let seed = 97531;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const bars = [];
    let previous = 100;
    for (let day = Date.UTC(2023, 0, 2); day <= Date.UTC(2025, 11, 31); day += DAY) {
      const timestamp = new Date(day);
      if (!perpetual && [0, 6].includes(timestamp.getUTCDay())) continue;
      const step = bars.length;
      const open = previous * (1 + (random() - 0.5) * 0.011);
      const cycle = 0.0038 * Math.sin(step / 35) + 0.0013 * Math.sin(step / 13);
      const close = open * (1.00045 + cycle + (random() - 0.5) * 0.03);
      const high = Math.max(open, close) * (1 + random() * 0.012);
      const low = Math.min(open, close) * (1 - random() * 0.012);
      const bar = { date: timestamp.toISOString().slice(0, 10), open, high, low, close };
      if (perpetual) {
        bar.mark = { open, high, low, close };
        bar.funding = [0, 8, 16].map(hour => ({ time: day + hour * 3600000, rate: 0.0001, price: open }));
      }
      bars.push(bar);
      previous = close;
    }
    return bars;
  }

  function checkConfig(config) {
    const { strategy, fast, slow, capital, fee, slippage, exposure, lot, start, end, periods } = config;
    if (strategy === 'custom') rules.validate(config.definition);
    else if (!Object.hasOwn(STRATEGIES, strategy)) throw new Error('请选择有效的策略。');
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
    if (config.market === 'perpetual') {
      const { direction, leverage, maintenanceRate, minQty = 0, minNotional = 0 } = config;
      if (!['long', 'short', 'both'].includes(direction)) throw new Error('请选择合约交易方向。');
      if (!Number.isInteger(leverage) || leverage < 1 || leverage > 125) {
        throw new Error('模拟杠杆须为 1 至 125 的整数。');
      }
      if (!Number.isFinite(maintenanceRate) || maintenanceRate <= 0 || maintenanceRate >= 100 / leverage) {
        throw new Error('维持保证金率须大于 0 且小于初始保证金率（100% ÷ 杠杆）。');
      }
      if (![minQty, minNotional].every(value => Number.isFinite(value) && value >= 0)) {
        throw new Error('合约最小数量或名义金额有误。');
      }
    } else if (config.market !== undefined && config.market !== 'spot') {
      throw new Error('不支持该市场类型。');
    }
    if (strategy === 'custom') {
      if (config.market === 'perpetual' && config.direction === 'short' && !config.definition.shortEntry) {
        throw new Error('只做空模式需要在策略工厂配置空头条件。');
      }
      return;
    }
    if (!STRATEGIES[strategy].fast) return;
    if (![fast, slow].every(period => Number.isInteger(period) && period >= 1 && period <= 500) || fast >= slow) {
      throw new Error('策略周期须在 1 至 500 之间，较短周期须小于较长周期。');
    }
  }

  function orderQuantity(budget, price, feeRate, lot, leverage = 1) {
    const rawLots = budget / (price * (1 / leverage + feeRate)) / lot;
    const nearest = Math.round(rawLots);
    const lots = Math.abs(rawLots - nearest) <= rawLots * Number.EPSILON * 2 ? nearest : Math.floor(rawLots);
    const decimals = lot.toFixed(8).replace(/0+$/, '').split('.')[1].length;
    const scale = 10 ** decimals;
    const quantity = lots * Math.round(lot * scale);
    if (!Number.isSafeInteger(quantity)) {
      throw new Error('订单数量超过精确计算范围，请调整资金规模或行情价格。');
    }
    return quantity / scale;
  }

  function makeAccount({ capital, fee, slippage, exposure, lot }) {
    let cash = capital, units = 0;
    const trades = [];
    const feeRate = fee / 10000;
    const slipRate = slippage / 10000;
    return {
      trades,
      execute(bar, target, signalDate) {
        if (target === Math.sign(units)) return;
        const side = target ? 'buy' : 'sell';
        const price = bar.open * (1 + (target ? slipRate : -slipRate));
        let count = units;
        if (target) {
          const budget = cash * exposure / 100;
          count = orderQuantity(budget, price, feeRate, lot);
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

  function makePerpetualAccount(config, prior) {
    const { capital, exposure, lot, leverage, minQty = 0, minNotional = 0 } = config;
    const feeRate = config.fee / 10000;
    const slipRate = config.slippage / 10000;
    const maintenance = config.maintenanceRate / 100;
    const trades = [];
    const settlements = [];
    let cash = prior?.walletBalance ?? capital;
    let units = prior?.units ?? 0;
    let entryPrice = prior?.entryPrice ?? 0;
    let liquidated = prior?.liquidated ?? false;
    let skippedEntries = 0;

    function equityAt(mark) {
      return cash + units * (mark - entryPrice);
    }

    function fill(date, signalDate, reference, target, liquidation = false) {
      const opening = target !== 0;
      const side = target > Math.sign(units) ? 'buy' : 'sell';
      const price = reference * (1 + (side === 'buy' ? slipRate : -slipRate));
      let count = Math.abs(units);
      let realizedPnl = 0;
      if (opening) {
        count = orderQuantity(cash * exposure / 100, price, feeRate, lot, leverage);
        if (!count || count < minQty || count * price < minNotional * (1 - Number.EPSILON * 2)) {
          skippedEntries++;
          return;
        }
        entryPrice = price;
      } else {
        realizedPnl = units * (price - entryPrice);
      }
      const direction = (opening ? target : units) > 0 ? 'long' : 'short';
      const action = (liquidation ? 'liquidate_' : opening ? 'open_' : 'close_') + direction;
      const commission = price * count * feeRate;
      cash = Math.max(0, cash + realizedPnl - commission);
      units = target * count;
      trades.push({ date, signalDate, side, action, price, units: count, realizedPnl, commission, cash });
    }

    function checkMargin(bar, mark, intraday = false) {
      if (!units || equityAt(mark) > Math.abs(units) * mark * maintenance) return;
      // 跳空直接按观察到的标记价退出，日内触线按维持保证金等式推算触发价。
      const trigger = (units * entryPrice - cash) / (units - Math.abs(units) * maintenance);
      fill(bar.date, null, intraday ? trigger : mark, 0, true);
      liquidated = true;
    }

    function settle(event) {
      if (!units) return;
      const income = -units * event.price * event.rate;
      cash += income;
      settlements.push({ ...event, units, income });
    }

    function rebalance(date, signalDate, price, target) {
      if (liquidated || target === null || target === Math.sign(units)) return;
      if (units) fill(date, signalDate, price, 0);
      if (target && cash > 0) fill(date, signalDate, price, target);
    }

    // 模拟盘仅按本次观察到的成交价和标记价处理，避免把历史开盘价用作实时成交价。
    function observe(quote, target) {
      const { time, price, mark, funding, signalDate } = quote;
      const date = new Date(time).toISOString().slice(0, 10);
      for (const event of funding) {
        settle(event);
        checkMargin({ date: new Date(event.time).toISOString().slice(0, 10) }, event.price);
      }
      checkMargin({ date }, mark);
      rebalance(date, signalDate, price, target);
      checkMargin({ date }, mark);
      const equity = equityAt(mark);
      if (!Number.isFinite(equity)) throw new Error('合约权益超出计算范围。');
      return { equity, units, entryPrice: units ? entryPrice : 0, walletBalance: cash, liquidated };
    }

    function step(bar, target, signalDate) {
      const { mark, funding } = bar;
      if (!mark || ![mark.open, mark.high, mark.low, mark.close].every(value => Number.isFinite(value) && value > 0)
          || !Array.isArray(funding)) {
        throw new Error(`${bar.date} 缺少合约标记价或资金费数据。`);
      }
      const start = Date.parse(bar.date);
      let previous = start - 1;
      for (const event of funding) {
        if (!Number.isSafeInteger(event.time) || event.time <= previous || event.time >= start + DAY
            || !Number.isFinite(event.rate) || !Number.isFinite(event.price) || event.price <= 0) {
          throw new Error(`${bar.date} 的资金费数据有误。`);
        }
        previous = event.time;
      }
      // 币安公布的整点结算时间可能有毫秒尾差。零点资金费归上一日持仓。
      const atOpen = start + 60000;
      for (const event of funding) {
        if (event.time < atOpen) settle(event);
      }
      checkMargin(bar, mark.open);
      rebalance(bar.date, signalDate, bar.open, target);
      checkMargin(bar, mark.open);
      checkMargin(bar, units > 0 ? mark.low : mark.high, true);
      for (const event of funding) {
        if (event.time < atOpen) continue;
        settle(event);
        checkMargin(bar, event.price);
      }
      checkMargin(bar, mark.close);
      const equity = equityAt(mark.close);
      if (!Number.isFinite(equity)) throw new Error('合约权益超出计算范围。');
      return { equity, units, markPrice: mark.close, walletBalance: cash };
    }

    function stats() {
      return {
        funding: settlements.reduce((sum, event) => sum + event.income, 0),
        liquidations: Number(liquidated),
        skippedEntries
      };
    }
    return { step, observe, stats, trades, settlements };
  }

  function summarize(curve, trades, capital, periods, key) {
    let peak = capital, maxDrawdown = 0, previous = capital;
    let sum = 0, squares = 0;
    for (const point of curve) {
      const equity = point[key];
      const dailyReturn = previous > 0 ? equity / previous - 1 : 0;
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

  function riskExit(definition, side, close, entryPrice) {
    if (!side || (!definition.stopLoss && !definition.takeProfit)) return;
    const change = side * (close - entryPrice) / entryPrice * 100;
    const tolerance = 1e-12;
    if (definition.stopLoss && change < 0 && -change + tolerance >= definition.stopLoss) return 'stopLoss';
    if (definition.takeProfit && change > 0 && change + tolerance >= definition.takeProfit) return 'takeProfit';
  }

  function run(bars, config) {
    if (config.strategy === 'custom') config = { ...config, exposure: config.definition?.exposure };
    checkConfig(config);
    const first = bars.findIndex(bar => bar.date >= config.start);
    const second = bars[first + 1];
    if (first < 0 || !second || second.date > config.end) {
      throw new Error('所选区间内至少需要两条行情。');
    }
    const preset = STRATEGIES[config.strategy];
    const definition = preset ? preset.conditions?.(config) : config.definition;
    const direction = config.market === 'perpetual' ? config.direction : 'long';
    const signal = definition && rules.compile(bars, definition, direction);
    const perpetual = config.market === 'perpetual';
    const account = perpetual ? makePerpetualAccount(config) : makeAccount(config);
    const benchmark = perpetual ? makePerpetualAccount({ ...config, leverage: 1 }) : makeAccount(config);
    const curve = [];
    let peak = config.capital;
    let target = 0;
    if (preset?.buyAtStart) target = direction === 'short' ? -1 : 1;
    let exitReason;
    for (let i = first; i < bars.length && bars[i].date <= config.end; i++) {
      const bar = bars[i];
      const signalDate = i > first ? bars[i - 1].date : null;
      const order = preset?.buyAtStart && i > first ? null : target;
      const tradeCount = account.trades.length;
      let position, reference;
      if (perpetual) {
        position = account.step(bar, order, signalDate);
        reference = benchmark.step(bar, i === first ? 1 : null, null);
      } else {
        if (order !== null) account.execute(bar, order, signalDate);
        if (i === first) benchmark.execute(bar, 1, null);
        position = account.mark(bar.close);
        reference = benchmark.mark(bar.close);
      }
      peak = Math.max(peak, position.equity);
      curve.push({ date: bar.date, ...position, benchmark: reference.equity, drawdown: position.equity / peak - 1 });
      if (!signal) continue;
      const lastTrade = account.trades.at(-1);
      if (exitReason && account.trades.length > tradeCount && !lastTrade.action?.startsWith('liquidate_')) {
        lastTrade.exitReason = exitReason;
      }
      const side = Math.sign(position.units);
      target = signal(i, preset ? target : side);
      exitReason = riskExit(definition, side, bar.close, lastTrade?.price);
      if (exitReason) target = 0;
    }
    const metrics = summarize(curve, account.trades, config.capital, config.periods, 'equity');
    const baseline = summarize(curve, benchmark.trades, config.capital, config.periods, 'benchmark');
    for (const report of [metrics, baseline]) {
      if (!Number.isFinite(report.annualReturn)) report.annualReturn = null;
    }
    const result = { version: VERSION, config: { ...config }, curve, metrics, baseline, trades: account.trades, benchmarkTrades: benchmark.trades };
    if (perpetual) {
      Object.assign(metrics, account.stats());
      Object.assign(baseline, benchmark.stats());
      result.settlements = account.settlements;
      result.benchmarkSettlements = benchmark.settlements;
    }
    return result;
  }

  function dailySignal(bars, config, previous) {
    checkConfig(config);
    const { strategy, fast, slow } = config;
    if (STRATEGIES[strategy]?.fast && bars.length < slow + Number(strategy === 'breakout')) {
      throw new Error('已收盘日线不足，无法计算策略信号。');
    }
    const last = bars.at(-1);
    const preset = STRATEGIES[strategy];
    const definition = preset ? preset.conditions?.(config) : config.definition;
    const signal = { date: last.date, close: last.close };
    if (preset?.buyAtStart) return { ...signal, target: config.direction === 'short' ? -1 : 1 };
    const side = Math.sign(previous?.account.units ?? 0);
    const evaluate = rules.compile(bars, definition, config.direction);
    const current = preset ? previous?.signal.target ?? 0 : side;
    const exitReason = riskExit(definition, side, last.close, previous?.account.entryPrice);
    signal.target = exitReason ? 0 : evaluate(bars.length - 1, current);
    if (strategy === 'custom') {
      signal.name = definition.name;
      signal.exitReason = exitReason;
      if (signal.target !== current && !exitReason) {
        const group = signal.target === 1 ? definition.entry : signal.target === -1 ? definition.shortEntry :
          current === 1 ? definition.exit : definition.shortExit;
        signal.conditions = rules.describeGroup(group);
      }
    }
    if (strategy === 'sma') {
      const mean = length => bars.slice(-length).reduce((sum, bar) => sum + bar.close, 0) / length;
      signal.fastMA = mean(fast);
      signal.slowMA = mean(slow);
    }
    if (strategy === 'breakout') {
      const channel = length => {
        const prior = bars.slice(-length - 1, -1);
        return { low: Math.min(...prior.map(bar => bar.low)), high: Math.max(...prior.map(bar => bar.high)) };
      };
      signal.entryChannel = channel(slow);
      signal.exitChannel = channel(fast);
    }
    return signal;
  }

  return { STRATEGIES, parseCsv, demoBars, run, dailySignal, makePerpetualAccount, checkConfig };
})();

if (typeof module !== 'undefined') module.exports = QuantEngine;
