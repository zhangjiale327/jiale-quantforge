'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { connect } = require('./gateway');
const { createMarketMonitor } = require('./alerts');
const { createCommands, paper, validId } = require('./commands');

const host = '127.0.0.1:8769';
const dataFile = path.resolve(__dirname, '../../.quantforge/qq.json');

function createBridge({ file = dataFile, startQrConnect, qrImage, gateway = connect, robot = paper, monitorFactory }) {
  let binding, commands, disconnect, scan, image, timeout, monitor;
  let phase = 'idle', warning = '';
  function save(next) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    binding = next;
  }
  function status(next, text = '') {
    phase = next;
    warning = text;
  }
  function online() {
    commands = createCommands(binding, save, { robot });
    disconnect = gateway(binding, commands.receive, status);
    monitor = monitorFactory?.({
      async notify(text) {
        if (!binding?.group || !disconnect?.sendGroup) throw new Error('群聊未绑定');
        await disconnect.sendGroup(binding.group, text);
      }
    });
  }
  function stopScan() {
    clearTimeout(timeout);
    const job = scan;
    scan = image = null;
    job?.cancel?.();
  }
  function stop() {
    stopScan();
    commands?.stop();
    disconnect?.();
    monitor?.stop();
    monitor = null;
    commands = disconnect = null;
    status('idle');
  }
  function begin() {
    if (binding || scan) return;
    const job = scan = {};
    status('loading');
    const fail = text => {
      if (job !== scan) return;
      stopScan();
      status('error', text);
    };
    timeout = setTimeout(() => fail('本次扫码已超时，请重新获取。'), 180000);
    job.cancel = startQrConnect({
      onQrDisplayed(url) {
        if (job !== scan) return;
        if (new URL(url).origin !== 'https://q.qq.com') return fail('二维码来源异常。');
        image = qrImage(url);
        status('scan');
      },
      onQrExpired() {
        if (job === scan) { image = null; status('loading'); }
      },
      onSuccess(credentials) {
        if (job !== scan) return;
        const [item] = credentials;
        if (!/^\d+$/.test(item?.appId) || !item.appSecret) return fail('获取凭证失败，请重新扫码。');
        try {
          save({ appId: item.appId, appSecret: item.appSecret, owner: validId(item.userOpenid) ? item.userOpenid : null });
        } catch { return fail('本机凭证保存失败，请检查目录写权限。'); }
        stopScan();
        online();
      },
      onFailure() { fail('获取二维码失败，请检查网络后重试。'); }
    }, { displayQrCodeToConsole: false, source: 'quantforge' });
  }

  function act(action) {
    if (action === '/connect') begin();
    if (action === '/disconnect') {
      fs.rmSync(file, { force: true });
      stop();
      binding = null;
    }
    if (action === '/retry' && binding && phase === 'error') { stop(); online(); }
    if (action === '/cancel' && scan) { stopScan(); status('idle'); }
    return {
      phase, warning, image, bound: !!binding, group: !!binding?.group,
      pin: phase === 'online' ? commands.pair() : undefined,
      monitor: monitor?.snapshot()
    };
  }

  if (fs.existsSync(file)) {
    binding = JSON.parse(fs.readFileSync(file, 'utf8'));
    online();
  }
  return { act, stop };
}

function createServer(bridge) {
  const files = {
    '/': ['panel.html', 'text/html'], '/panel.js': ['panel.js', 'text/javascript'],
    '/panel.css': ['panel.css', 'text/css'], '/styles.css': ['../../styles.css', 'text/css']
  };
  return http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    function end(code, content = '', type = 'application/json') {
      res.writeHead(code, { 'Content-Type': type + '; charset=utf-8' });
      res.end(content);
    }
    if (req.headers.host !== host) return end(403);
    try {
      if (req.method === 'GET' && Object.hasOwn(files, req.url)) {
        const [file, type] = files[req.url];
        return end(200, fs.readFileSync(path.join(__dirname, file)), type);
      }
      if (req.method !== 'POST' || req.headers.origin !== 'http://' + host ||
          req.headers['content-type'] !== 'application/json') return end(403);
      if (!['/status', '/connect', '/cancel', '/disconnect', '/retry'].includes(req.url)) return end(404);
      end(200, JSON.stringify(bridge.act(req.url)));
    } catch { end(500); }
  });
}

async function start() {
  const { startQrConnect } = await import('@tencent-connect/qqbot-connector');
  const qrcode = require('qrcode-generator');
  function qrImage(url) {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    return qr.createDataURL(5);
  }
  const bridge = createBridge({ startQrConnect, qrImage, monitorFactory: createMarketMonitor });
  const server = createServer(bridge);
  server.once('error', error => {
    bridge.stop();
    console.error(error.code === 'EADDRINUSE' ? 'QQ 连接页端口已占用，请检查现有服务。' : 'QQ 连接页启动失败。');
    process.exitCode = 1;
  });
  server.listen(8769, '127.0.0.1', () => console.log('QuantForge · 官方 QQ 机器人 http://' + host + '/'));
}

if (require.main === module) start().catch(() => {
  console.error('启动失败，请检查 Node.js 版本、QQ 依赖和本机绑定文件。');
  process.exitCode = 1;
});

module.exports = { createBridge, createServer };
