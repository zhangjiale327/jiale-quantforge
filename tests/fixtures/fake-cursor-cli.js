#!/usr/bin/env node
'use strict';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  process.stdout.write(`Usage: fake-cursor-cli [options]
  -p, --print
  --mode <mode>  plan or ask
  --model <model>
  --trust
  --sandbox <mode>
  --output-format <format>  text json stream-json
`);
  process.exit(0);
}

const modelIndex = args.indexOf('--model');
const model = modelIndex >= 0 ? args[modelIndex + 1] : '';
if (model === 'hang-model') {
  setTimeout(() => {}, 30000);
  return;
}

if (model === 'malicious-model') {
  process.stdout.write(JSON.stringify({
    type: 'result', is_error: false,
    result: JSON.stringify({ summary: '<script>alert(1)</script>', risk: 'x', missing: 'y', extra: true })
  }));
  process.exit(0);
}

const prompt = args[args.length - 1] || '';
if (prompt === 'test-chat') {
  const configDir = process.env.CURSOR_CONFIG_DIR;
  let web = false;
  try {
    web = JSON.parse(require('node:fs').readFileSync(require('node:path').join(configDir, 'cli-config.json'), 'utf8')).autoAcceptWebSearch === true;
  } catch {}
  if (args[args.indexOf('--mode') + 1] !== 'ask' || args[args.indexOf('--sandbox') + 1] !== 'enabled' ||
      !args.includes('--trust') || !web) process.exit(3);
}
if (/account|DINGTALK|webhook|paper\.json|api[_-]?key/i.test(prompt)) {
  process.stderr.write('prompt leaked private fields');
  process.exit(2);
}

process.stdout.write(JSON.stringify({
  type: 'result',
  is_error: false,
  result: JSON.stringify({
    summary: '虚构行情显示短线与日线方向需要分开看。',
    risk: '仅凭本次快照无法判断是否反转。',
    missing: '未提供实际持仓。'
  })
}));
