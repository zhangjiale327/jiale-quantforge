'use strict';

const BreakoutStrategy = {
  label: '通道突破',
  description: '收盘突破此前入场通道的最高价时买入，跌破退出通道的最低价时卖出。',
  contractDescription: () => '突破长通道时顺势开仓，反向突破短通道时退出。',
  fast: ['退出通道', 20],
  slow: ['入场通道', 55],
  conditions({ fast, slow }) {
    return {
      entry: { match: 'all', rules: [{ indicator: 'high', operator: 'gt', period: slow }] },
      exit: { match: 'all', rules: [{ indicator: 'low', operator: 'lt', period: fast }] },
      shortEntry: { match: 'all', rules: [{ indicator: 'low', operator: 'lt', period: slow }] },
      shortExit: { match: 'all', rules: [{ indicator: 'high', operator: 'gt', period: fast }] }
    };
  }
};

if (typeof module !== 'undefined') module.exports = BreakoutStrategy;
