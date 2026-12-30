'use strict';

const intel = require('../market-data');
const { createQuery } = require('./qq/market');

const query = createQuery();
const modes = ['多空比', '挂单', '市场分析', '巨鲸', '持仓分布', '清算地图', '清算热力图'];

// Only fixed public queries. Custom wallet lists stay in their browser.
async function marketRequest({ type, pair, mode, force = false }, signal) {
  if (typeof force !== 'boolean') throw new Error('刷新参数无效');
  if (type === 'sample') return intel.sample(undefined, signal, { force });
  if (typeof pair !== 'string') throw new Error('请输入币种');
  if (type === 'binance') return intel.binance(pair, signal, { force });
  if (type === 'query' && modes.includes(mode)) return query(pair, mode, { structured: true });
  throw new Error('不支持的行情查询');
}

module.exports = { marketRequest };
