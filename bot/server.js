'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { initialState, scan, restoreState, startState, resetState, scalpDefaults } = require('./robot.js');
const { riskDefaults, resumeBlock } = require('./risk.js');
const { makeChannels, notificationText } = require('./notify.js');
const { tradeNotices } = require('./trade-notice.js');
const { createDecisionStore, replay } = require('./decisions');
const { createAiService } = require('./ai.js');
const { marketRequest } = require('./market-service');
const { shared } = require('../market-cache');
const { readImage, recognize, maxBytes } = require('./position-image');
const { review } = require('./position-review');
const { readCard } = require('./position-vision');
const { classify } = require('./position-intent');
const { createAssistant } = require('./assistant.js');

const root = path.resolve(__dirname, '..');
const dataDir = path.join(root, '.quantforge');
const decisions = createDecisionStore(dataDir);
const stateFile = path.join(dataDir, 'paper.json');
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const channels = makeChannels(process.env);
const ai = createAiService({
  dataDir,
  env: process.env,
  async onResult(result) {
    if (!ai.config.notify || !channels.length || result.status !== 'ready') return;
    const text = [
      'QuantForge · AI 解读补充',
      result.symbol,
      result.output.summary,
      result.output.risk,
      result.output.missing
    ].filter(Boolean).join('\n');
    await Promise.allSettled(channels.map(channel => channel.send(text)));
  }
});
const port = 8768;
const host = '127.0.0.1:' + port;
const origin = 'http://' + host;
const staticFiles = new Set([
  'market.html', 'market-data.js', 'market-ui.js', 'market.css',
  'index.html', 'app.js', 'market-cache.js', 'binance.js', 'engine.js', 'styles.css',
  'robot.html', 'robot-ui.js', 'position-ui.js', 'robot.css', 'studio.js', 'market-picker.js',
  'strategies/rules.js', 'strategies/sma.js', 'strategies/breakout.js', 'strategies/hold.js'
]);
const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
const interval = 60000;
let state = fs.existsSync(stateFile) ? restoreState(JSON.parse(fs.readFileSync(stateFile, 'utf8'))) : initialState(scalpDefaults);
const shouldScan = () => state.running || state.risk.pending?.length > 0;
const assistant = createAssistant({ ai, state: () => state, dataDir, ttlMinutes: process.env.QF_CHAT_TTL_MINUTES });
setInterval(assistant.prune, 60000).unref();
let busy = false;
let nextScan = 0;

function save(updated) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile + '.tmp', JSON.stringify(updated), { mode: 0o600 });
  fs.renameSync(stateFile + '.tmp', stateFile);
  state = updated;
}

async function tick() {
  if (busy || !shouldScan()) return;
  busy = true;
  nextScan = Date.now() + interval;
  try {
    const previous = state;
    const audit = { config: ai.config };
    const updated = await scan(state, undefined, ai.ask, Date.now, audit);
    if (!shouldScan()) {
      decisions.save(audit.record, false);
      return;
    }
    const events = updated.events.filter(event => !state.events.includes(event));
    save(updated);
    decisions.save(audit.record, true);
    if (!updated.portfolio) ai.consider({ previous, updated, events });
    const notices = tradeNotices(events);
    if (notices.length) {
      await fetch('http://127.0.0.1:8769/notify', {
        method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: notices.join('\n\n').slice(0, 1800) }),
        signal: AbortSignal.timeout(8000), redirect: 'error'
      }).catch(() => {});
    }
    if (!events.length || !channels.length) return;

    const outcomes = await Promise.allSettled(channels.map(channel => channel.send(notificationText(events))));
    const delivery = outcomes.map((outcome, index) => ({
      name: channels[index].name, sent: outcome.status === 'fulfilled'
    }));
    save({
      ...state,
      events: state.events.map(event => events.includes(event) ? { ...event, delivery } : event)
    });
  } catch (error) {
    if (shouldScan()) save({ ...state, errors: { 行情: error.message }, lastScan: Date.now() });
  } finally {
    busy = false;
  }
}

function runTick() {
  tick().catch(() => {
    state = { ...state, running: false, errors: { 服务: '保存模拟账本失败，已停止轮询。请检查目录写权限和磁盘空间。' } };
    console.error(state.errors.服务);
  });
}

function archiveLedger() {
  if (fs.existsSync(stateFile)) {
    fs.copyFileSync(stateFile, path.join(dataDir, 'paper-' + Date.now() + '.json'), fs.constants.COPYFILE_EXCL);
  }
}

function start(settings) {
  if (state.running || busy) throw new Error('当前轮询尚未停止。');
  const { changed, next } = startState(state, settings);
  if (changed) archiveLedger();
  if (changed) ai.discard();
  save(next);
  runTick();
}

function reset(settings) {
  if (busy) throw new Error('当前轮询尚未停止。');
  archiveLedger();
  ai.discard();
  save(resetState(state, settings || state.settings));
}

function status() {
  return {
    ...state, busy, riskDefaults, resumeBlock: resumeBlock(state), nextScan: shouldScan() ? nextScan : null,
    channels: [...channels.map(channel => channel.name), 'QQ 开平仓通知'], ai: ai.snapshot(), decisions: decisions.status()
  };
}

function json(response, code, value) {
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

async function handle(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  if (request.headers.host !== host) return json(response, 403, { error: '请通过本机服务地址访问。' });
  const pathname = request.url.split('?')[0];
  if (request.method === 'GET') {
    if (pathname === '/api/decisions') {
      const before = new URL(request.url, origin).searchParams.get('before');
      return json(response, 200, decisions.list(before));
    }
    if (pathname.startsWith('/api/decisions/')) {
      return json(response, 200, decisions.read(pathname.slice('/api/decisions/'.length)));
    }
    if (pathname === '/api/market/cache') return json(response, 200, shared.stats());
    if (pathname === '/api/robot') return json(response, 200, status());
    if (pathname === '/api/robot/context') {
      const { running, settings, lastScan, positions, errors, events, risk } = state;
      return json(response, 200, {
        mode: 'paper', market: 'binance-usdt-perpetual', interval: state.portfolio ? '5m' : '1d',
        running, settings, portfolio: state.portfolio, risk, lastScan, positions, errors, events: events.slice(0, 20)
      });
    }
    const file = pathname === '/' ? 'robot.html' : pathname.slice(1);
    if (staticFiles.has(file)) {
      const body = fs.readFileSync(path.join(root, file));
      response.writeHead(200, { 'Content-Type': types[path.extname(file)] + '; charset=utf-8' });
      response.end(body);
      return;
    }
  }
  if (request.method === 'POST') {
    const qqImage = pathname === '/api/position/qq-card';
    const image = qqImage || pathname === '/api/position/recognize';
    const allowed = image ? ['image/png', 'image/jpeg'] : ['application/json'];
    if (request.headers.origin !== origin || !allowed.includes(request.headers['content-type'])) {
      return json(response, 403, { error: '仅支持本机控制台操作。' });
    }
    if (image) {
      if (Number(request.headers['content-length']) > maxBytes) return json(response, 413, { error: '图片不能超过 8 MB。' });
      const useVision = qqImage && process.env.QF_QQ_POSITION_VISION === 'true' && ai.config.enabled;
      const identify = useVision ? card => readCard(ai, card) : undefined;
      return json(response, 200, await recognize(await readImage(request), identify));
    }
    const buffers = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 16384) return json(response, 413, { error: '配置过长。' });
      buffers.push(chunk);
    }
    if (pathname === '/api/position/question') {
      // Leave the shared model available for the next scheduled scan.
      if (busy || (shouldScan() && nextScan - Date.now() < 22000)) return json(response, 200, { intent: 'unknown' });
      const { question } = JSON.parse(Buffer.concat(buffers).toString('utf8'));
      return json(response, 200, { intent: await classify(ai, question) });
    }
    if (pathname === '/api/position/analyze') {
      const data = JSON.parse(Buffer.concat(buffers).toString('utf8'));
      return json(response, 200, await review(data));
    }
    if (pathname === '/api/decisions/replay') {
      const { id } = JSON.parse(Buffer.concat(buffers).toString('utf8'));
      if (typeof id !== 'string') return json(response, 400, { error: '请选择决策记录' });
      return json(response, 200, await replay(decisions.read(id)));
    }
    if (pathname === '/api/market') {
      const data = JSON.parse(Buffer.concat(buffers).toString('utf8'));
      const controller = new AbortController();
      response.once('close', () => controller.abort());
      const result = await marketRequest(data, controller.signal);
      if (!response.destroyed) json(response, 200, result);
      return;
    }
    if (pathname === '/api/assistant/history') {
      const { session } = JSON.parse(Buffer.concat(buffers).toString('utf8'));
      return json(response, 200, assistant.history(session));
    }
    if (pathname === '/api/assistant') {
      const data = JSON.parse(Buffer.concat(buffers).toString('utf8'));
      return json(response, 200, await assistant.respond(data));
    }
    if (pathname === '/api/robot/start') {
      start(JSON.parse(Buffer.concat(buffers).toString('utf8')));
      return json(response, 200, status());
    }
    if (pathname === '/api/robot/pause') {
      save({ ...state, running: false });
      ai.discard();
      return json(response, 200, status());
    }
    if (pathname === '/api/robot/reset') {
      const data = JSON.parse(Buffer.concat(buffers).toString('utf8') || '{}');
      reset(data.settings || state.settings);
      return json(response, 200, status());
    }
  }
  json(response, 404, { error: '未找到资源。' });
}

http.createServer((request, response) => {
  handle(request, response).catch(error => {
    const message = error.code || error instanceof SyntaxError ? '请求或账本保存失败。' : error.message;
    json(response, 400, { error: message });
  });
}).listen(port, '127.0.0.1', () => {
  console.log('QuantForge 模拟机器人 ' + origin);
  if (shouldScan()) runTick();
  setInterval(() => {
    if (shouldScan() && Date.now() >= nextScan) runTick();
  }, 1000);
});
