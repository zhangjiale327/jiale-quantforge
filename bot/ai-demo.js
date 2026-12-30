'use strict';

const { createAiService } = require('./ai.js');

const now = Date.UTC(2026, 11, 30, 3);
const previous = { positions: {}, running: true };
const updated = {
  running: true,
  errors: {},
  positions: {
    DEMOUSDT: {
      symbol: 'DEMOUSDT', time: now - 1000, price: 100, mark: 100.1, changePct: 5.2,
      signal: { date: '2026-12-29', close: 96, target: -1, fastMA: 95, slowMA: 110 }
    }
  }
};
const events = [{
  type: 'move', symbol: 'DEMOUSDT', time: now - 1000, price: 100, changePct: 5.2,
  message: '虚构：24 小时上涨 5.20%'
}];

async function main() {
  const ai = createAiService({
    config: {
      enabled: true, provider: 'mock', model: '', cliPath: '',
      dailyLimit: 10, timeoutMs: 5000, notify: false
    },
    now: () => now
  });
  ai.consider({ previous, updated, events });
  await ai.flush();
  console.log(JSON.stringify(ai.snapshot(), null, 2));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
