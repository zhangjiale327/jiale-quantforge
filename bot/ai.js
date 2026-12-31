'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const signalNames = { 1: '做多', 0: '空仓', '-1': '做空' };
const quoteMaxAge = 180000;
const outputLimit = 8000;
const assistantOutputLimit = 32000;
const fieldLimit = 180;
const queueLimit = 20;
const cooldownMs = 60 * 60 * 1000;

function readConfig(env = process.env) {
  const dailyLimit = Number(env.QF_AI_DAILY_LIMIT || 100);
  const timeoutMs = Number(env.QF_AI_TIMEOUT_MS || 45000);
  return {
    enabled: env.QF_AI_ENABLED === 'true',
    provider: env.QF_AI_PROVIDER || 'cursor-cli',
    model: typeof env.QF_AI_MODEL === 'string' ? env.QF_AI_MODEL.trim() : '',
    cliPath: typeof env.QF_AI_CLI_PATH === 'string' ? env.QF_AI_CLI_PATH.trim() : '',
    dailyLimit: Number.isInteger(dailyLimit) && dailyLimit > 0 && dailyLimit <= 100 ? dailyLimit : 100,
    timeoutMs: Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 120000 ? timeoutMs : 45000,
    notify: env.QF_AI_NOTIFY === 'true'
  };
}

function utcDay(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function clip(value, limit = fieldLimit) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function inspectCliHelp(text) {
  const help = String(text || '');
  const missing = [];
  if (!/(^|\s)(-p|--print)(\s|,|$)/m.test(help) && !/--print/.test(help)) missing.push('非交互输出 -p/--print');
  if (!/--mode/.test(help) || !/\bask\b/.test(help)) missing.push('只读模式 --mode ask');
  if (!/--model/.test(help)) missing.push('指定模型 --model');
  if (!/--output-format/.test(help) || !/\bjson\b/.test(help)) missing.push('JSON 输出 --output-format json');
  if (!/--trust/.test(help)) missing.push('空目录信任 --trust');
  return { ok: missing.length === 0, missing, printFlag: /(^|\s)-p(\s|,|$)/m.test(help) ? '-p' : '--print' };
}

function extractJson(text) {
  const source = String(text || '').trim();
  const start = source.indexOf('{');
  const end = source.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('模型未返回 JSON。');
  return JSON.parse(source.slice(start, end + 1));
}

function parseModelOutput(raw) {
  if (typeof raw !== 'string' || raw.length > outputLimit) throw new Error('模型输出过长或为空。');
  const data = extractJson(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('模型输出结构无效。');
  const keys = Object.keys(data);
  if (keys.some(key => !['summary', 'risk', 'missing'].includes(key))) throw new Error('模型输出包含未允许字段。');
  if (typeof data.summary !== 'string' || typeof data.risk !== 'string' ||
      (data.missing !== undefined && typeof data.missing !== 'string')) throw new Error('模型解读内容必须为文本。');
  const result = {
    summary: clip(data.summary),
    risk: clip(data.risk),
    missing: clip(data.missing)
  };
  if (!result.summary || !result.risk) throw new Error('模型输出缺少 summary 或 risk。');
  if (/[<>]/.test(result.summary + result.risk + result.missing)) throw new Error('模型输出包含不被接受的标记。');
  return result;
}

function parseCliOutput(stdout, parse = parseModelOutput, limit = outputLimit) {
  if (typeof stdout !== 'string' || stdout.length > limit) throw new Error('CLI 输出过长或为空。');
  const outer = JSON.parse(stdout);
  if (!outer || typeof outer !== 'object') throw new Error('CLI 外层结果无效。');
  if (outer.is_error) throw new Error('CLI 返回错误。');
  const inner = outer.result ?? outer.text ?? outer.output;
  if (typeof inner !== 'string') throw new Error('CLI 未返回可解析文本。');
  return parse(inner);
}

function allowedInput(event, position, previous, now) {
  if (!event || !['move', 'signal'].includes(event.type)) return null;
  if (typeof event.symbol !== 'string' || !/^[A-Z0-9]{1,26}USDT$/.test(event.symbol)) return null;
  if (!position || position.symbol !== event.symbol) return null;
  if (!Number.isSafeInteger(position.time) || position.time > now || now - position.time > quoteMaxAge) return null;
  if (![position.price, position.mark, position.changePct].every(Number.isFinite) || position.price <= 0 || position.mark <= 0) {
    return null;
  }
  const signal = position.signal;
  const lastClosedDay = new Date(position.time - 86400000).toISOString().slice(0, 10);
  const daily = signal?.date === lastClosedDay && [-1, 0, 1].includes(signal.target) ? {
    dateUTC: lastClosedDay,
    strategyTarget: signalNames[signal.target],
    close: Number.isFinite(signal.close) ? signal.close : undefined,
    fastMA: Number.isFinite(signal.fastMA) ? signal.fastMA : undefined,
    slowMA: Number.isFinite(signal.slowMA) ? signal.slowMA : undefined
  } : null;
  const previousTarget = previous?.positions?.[event.symbol]?.signal?.target;
  const initial = event.type === 'signal' && previousTarget === undefined;
  const reversal = event.type === 'signal' && previousTarget !== undefined && previousTarget !== signal?.target;
  return {
    category: event.type,
    kind: event.type === 'move' ? 'move' : initial ? 'initial' : reversal ? 'reversal' : 'signal',
    symbol: event.symbol,
    quoteUTC: new Date(position.time).toISOString(),
    priceUSDT: position.price,
    markUSDT: position.mark,
    change24hPct: position.changePct,
    dailySignal: daily
  };
}

function eventKey(event) {
  return [event.symbol, event.type, event.time, event.signal?.date || '', event.signal?.target ?? ''].join(':');
}

function mergeJobs(events, previous, updated, now) {
  const jobs = [];
  const bySymbol = new Map();
  for (const event of events) {
    if (!['move', 'signal'].includes(event.type)) continue;
    if (updated.errors?.[event.symbol] || updated.errors?.['行情'] || updated.errors?.['服务']) continue;
    const input = allowedInput(event, updated.positions?.[event.symbol], previous, now);
    if (!input) continue;
    const current = bySymbol.get(event.symbol);
    if (!current) {
      const job = { symbol: event.symbol, time: event.time, categories: [event.type], keys: [eventKey(event)], inputs: [input] };
      bySymbol.set(event.symbol, job);
      jobs.push(job);
      continue;
    }
    current.categories.push(event.type);
    current.keys.push(eventKey(event));
    current.inputs.push(input);
    current.time = Math.max(current.time, event.time);
  }
  return jobs;
}

function promptFor(job) {
  return [
    '只分析以下 QuantForge 模拟盘快照，不调用任何工具，不读取文件，不下单，不给出交易指令。',
    '只返回一个 JSON 对象，字段恰好为 summary、risk、missing，内容用简短中文。',
    '价格、涨跌幅和策略方向以输入数据为准，不要编造新闻、仓位或未来价格。',
    JSON.stringify({
      symbol: job.symbol,
      categories: job.categories,
      snapshots: job.inputs
    })
  ].join('\n');
}

function mockAnalyze(job) {
  const move = job.inputs.find(item => item.category === 'move');
  const signal = job.inputs.find(item => item.category === 'signal') || job.inputs[0];
  const change = signal.change24hPct;
  const target = signal.dailySignal?.strategyTarget || '未知';
  const diverged = (change > 0 && target === '做空') || (change < 0 && target === '做多');
  return {
    summary: clip(`${job.symbol} 近 24 小时涨跌 ${change}%，已收盘日线策略目标为${target}。` +
      (diverged ? '短线涨跌与日线策略方向不一致。' : '短线涨跌与日线策略方向一致。')),
    risk: clip(move
      ? '涨跌幅已触及提醒阈值。仅凭本次快照无法判断趋势是否反转。'
      : '仅凭本次快照无法判断趋势是否反转，需等待后续已收盘日线。'),
    missing: clip(signal.dailySignal ? '未提供实际持仓、资金和完整成交记录。' : '日线信号缺失或日期不匹配。')
  };
}

function runCommand(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 1000).unref();
      reject(new Error('模型调用超时。'));
    }, options.timeoutMs);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > (options.outputLimit || outputLimit)) child.kill('SIGKILL');
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
      if (stderr.length > (options.outputLimit || outputLimit)) child.kill('SIGKILL');
    });
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (stdout.length > (options.outputLimit || outputLimit)) return reject(new Error('模型输出过长。'));
      if (code !== 0) return reject(new Error(stderr.trim() ? 'CLI 调用失败。' : 'CLI 异常退出。'));
      resolve(stdout);
    });
  });
}

function minimalEnv() {
  return {
    PATH: '/usr/bin:/bin:/opt/homebrew/bin',
    HOME: os.homedir(),
    USER: process.env.USER || '',
    LANG: 'en_US.UTF-8',
    NO_OPEN_BROWSER: '1'
  };
}

function assistantEnv(workdir) {
  const configDir = path.join(workdir, 'cli-config');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  let cfg = { version: 1, permissions: { allow: [], deny: [] } };
  try {
    cfg = { ...cfg, ...JSON.parse(fs.readFileSync(path.join(os.homedir(), '.cursor', 'cli-config.json'), 'utf8')) };
  } catch {}
  cfg.autoAcceptWebSearch = true;
  cfg.sandbox = { ...(cfg.sandbox && typeof cfg.sandbox === 'object' ? cfg.sandbox : {}), mode: 'enabled', networkAccess: 'allow_all' };
  fs.writeFileSync(path.join(configDir, 'cli-config.json'), JSON.stringify(cfg), { mode: 0o600 });
  return { ...minimalEnv(), CURSOR_CONFIG_DIR: configDir };
}

function createCliProvider(config) {
  let probed;
  return async function analyze(job, { prompt, parse, image, classification } = {}) {
    if (!path.isAbsolute(config.cliPath)) throw new Error('请将 QF_AI_CLI_PATH 设为 Cursor CLI 的绝对路径。');
    if (!config.model) throw new Error('请填写个人 CLI 实际可用的 QF_AI_MODEL。');
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'qf-ai-'));
    try {
      if (!probed) {
        const help = await runCommand(config.cliPath, ['--help'], {
          cwd: workdir, env: minimalEnv(), timeoutMs: 8000
        });
        probed = { ...inspectCliHelp(help), sandbox: /--sandbox/.test(help) };
      }
      if (!probed.ok) throw new Error('本机 CLI 缺少安全调用所需参数：' + probed.missing.join('、') + '。');
      if (prompt && !probed.sandbox) throw new Error('对话需要 CLI 支持 --sandbox。');
      if (image) {
        if (!prompt || !Buffer.isBuffer(image)) throw new Error('持仓卡片无效');
        fs.writeFileSync(path.join(workdir, 'position.png'), image, { mode: 0o600, flag: 'wx' });
      }
      const stdout = await runCommand(config.cliPath, [
        probed.printFlag, '--mode', 'ask', '--trust', ...(prompt ? ['--sandbox', 'enabled'] : []),
        '--model', config.model, '--output-format', 'json', prompt || promptFor(job)
      ], {
        cwd: workdir,
        env: prompt && !image && !classification ? assistantEnv(workdir) : minimalEnv(),
        timeoutMs: classification ? 12000 : (prompt ? Math.min(120000, Math.max(config.timeoutMs, 90000)) : config.timeoutMs),
        outputLimit: prompt ? assistantOutputLimit : outputLimit
      });
      return parseCliOutput(stdout, parse, prompt ? assistantOutputLimit : outputLimit);
    } finally {
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  };
}

function emptyStore(now) {
  return { day: utcDay(now), attempts: 0, seen: [], cooldown: {}, results: [] };
}

function createAiService(options = {}) {
  const config = options.config || readConfig(options.env);
  const dataDir = options.dataDir;
  const storeFile = dataDir ? path.join(dataDir, 'ai.json') : null;
  const nowFn = options.now || Date.now;
  let store = emptyStore(nowFn());
  if (storeFile && fs.existsSync(storeFile)) {
    try { store = { ...emptyStore(nowFn()), ...JSON.parse(fs.readFileSync(storeFile, 'utf8')) }; }
    catch { store = emptyStore(nowFn()); }
  }
  let generation = 1;
  let running = false;
  const queue = [];
  const provider = options.provider || (config.provider === 'mock' ? async job => mockAnalyze(job) :
    config.provider === 'cursor-cli' ? createCliProvider(config) : null);

  function persist() {
    if (!storeFile) return;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(storeFile + '.tmp', JSON.stringify(store), { mode: 0o600 });
    fs.renameSync(storeFile + '.tmp', storeFile);
  }

  function remember(keys) {
    for (const key of keys) store.seen.push(key);
    store.seen = store.seen.slice(-200);
  }

  function rotate(now) {
    const day = utcDay(now);
    if (store.day !== day) store = { ...emptyStore(now), results: store.results.slice(0, 20) };
  }

  function snapshot() {
    rotate(nowFn());
    return {
      model: config.enabled ? config.model : '',
      enabled: config.enabled,
      provider: config.provider,
      notify: config.notify,
      dailyLimit: config.dailyLimit,
      attempts: store.attempts,
      results: store.results.slice(0, 20)
    };
  }

  function record(entry) {
    store.results = [entry, ...store.results].slice(0, 50);
    persist();
  }

  // Debit before yielding so manual questions and automatic alerts share a single daily limit.
  function debit() {
    rotate(nowFn());
    if (store.attempts >= config.dailyLimit) return false;
    store.attempts += 1;
    persist();
    return true;
  }

  let answering = false;
  async function ask(prompt, parse, image, { classification } = {}) {
    if (!config.enabled || config.provider !== 'cursor-cli' || !provider) {
      throw new Error('未启用真实模型');
    }
    if (answering) throw new Error('上一条分析仍在生成');
    if (!debit()) throw new Error('今日模型调用已达上限');
    answering = true;
    try {
      return await provider(null, { prompt, parse, image, classification });
    } catch (error) {
      const message = String(error && error.message || '');
      if (/超时/.test(message)) throw new Error('模型分析超时，请稍后重试');
      if (/JSON|字段|标记|结构|缺少回复|过长|CLI/.test(message)) throw new Error('模型已返回内容，但解读格式无效，请再试一次');
      throw new Error('模型暂时连不上，请检查网络与 Cursor 登录状态');
    } finally {
      answering = false;
    }
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const job = queue.shift();
        const token = job.generation;
        const now = nowFn();
        rotate(now);
        if (token !== generation) continue;
        if (!debit()) {
          remember(job.keys);
          record({
            id: job.keys.join('|'), symbol: job.symbol, eventTime: job.time, generatedAt: now,
            status: 'skipped', reason: '今日 AI 调用次数已达上限。', input: job.inputs
          });
          continue;
        }
        try {
          if (!provider) throw new Error('未配置可用的模型路线。');
          const output = parseModelOutput(JSON.stringify(await provider(job)));
          if (token !== generation) continue;
          for (const category of job.categories) store.cooldown[job.symbol + ':' + category] = nowFn();
          remember(job.keys);
          record({
            id: job.keys.join('|'), symbol: job.symbol, eventTime: job.time, generatedAt: nowFn(),
            status: 'ready', categories: job.categories, kinds: job.inputs.map(item => item.kind),
            input: job.inputs, output
          });
          if (typeof options.onResult === 'function') await options.onResult(snapshot().results[0]);
        } catch (error) {
          if (token !== generation) continue;
          remember(job.keys);
          record({
            id: job.keys.join('|'), symbol: job.symbol, eventTime: job.time, generatedAt: nowFn(),
            status: 'failed', reason: clip(error.message, 120), input: job.inputs
          });
        }
      }
    } finally {
      running = false;
    }
  }

  function consider({ previous, updated, events }) {
    const now = nowFn();
    rotate(now);
    if (!config.enabled || !updated?.running) return snapshot();
    const jobs = mergeJobs(events || [], previous, updated, now);
    for (const item of jobs) {
      let job = item;
      if (job.keys.every(key => store.seen.includes(key))) continue;
      const kept = job.categories
        .map((category, index) => ({ category, index }))
        .filter(entry => {
          if (job.inputs[entry.index]?.kind === 'reversal') return true;
          return now - (store.cooldown[job.symbol + ':' + entry.category] || 0) >= cooldownMs;
        });
      if (!kept.length) continue;
      job = {
        ...job,
        categories: kept.map(item => job.categories[item.index]),
        inputs: kept.map(item => job.inputs[item.index]),
        keys: kept.map(item => job.keys[item.index])
      };
      if (queue.length >= queueLimit) {
        remember(job.keys);
        record({
          id: job.keys.join('|'), symbol: job.symbol, eventTime: job.time, generatedAt: now,
          status: 'skipped', reason: 'AI 队列已满，已跳过本次解读。', input: job.inputs
        });
        continue;
      }
      queue.push({ ...job, generation });
    }
    persist();
    pump().catch(() => {});
    return snapshot();
  }

  function discard() {
    generation += 1;
    queue.length = 0;
  }

  async function flush() {
    while (running || queue.length) await new Promise(resolve => setTimeout(resolve, 10));
  }

  return { config, snapshot, consider, discard, flush, ask };
}

module.exports = {
  readConfig, inspectCliHelp, parseModelOutput, parseCliOutput, allowedInput,
  mergeJobs, mockAnalyze, promptFor, createAiService, createCliProvider
};
