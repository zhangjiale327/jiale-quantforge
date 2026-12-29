'use strict';

const SmaStrategy = {
  label: '双均线趋势',
  description: '快均线高于慢均线时持有，低于或等于时退出。',
  contractDescription: () => '快线高于慢线时看多，低于时看空，相等时平仓。',
  fast: ['快线周期', 20],
  slow: ['慢线周期', 60],
  conditions({ fast, slow }) {
    const pair = { indicator: 'sma', fast, slow };
    return {
      entry: { match: 'all', rules: [{ ...pair, operator: 'gt' }] },
      exit: { match: 'all', rules: [{ ...pair, operator: 'lte' }] },
      shortEntry: { match: 'all', rules: [{ ...pair, operator: 'lt' }] },
      shortExit: { match: 'all', rules: [{ ...pair, operator: 'gte' }] }
    };
  }
};

if (typeof module !== 'undefined') module.exports = SmaStrategy;
