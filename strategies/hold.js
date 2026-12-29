'use strict';

const HoldStrategy = {
  label: '买入持有',
  description: '区间首日开盘建仓，持有至区间结束。',
  contractDescription: direction => direction === 'short' ? '首日开空并持有。' : '首日开多并持有。',
  buyAtStart: true
};

if (typeof module !== 'undefined') module.exports = HoldStrategy;
