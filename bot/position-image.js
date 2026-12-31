'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const maxBytes = 8 * 1024 * 1024;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const jpeg = Buffer.from([255, 216, 255]);

async function readImage(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('请上传不超过 8 MB 的截图。');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks);
  if (![png, jpeg].some(header => bytes.subarray(0, header.length).equals(header))) {
    throw new Error('请上传 PNG 或 JPEG 截图。');
  }
  return bytes;
}

function numberIn(text) {
  const match = text.match(/^\s*[:：]?\s*[$¥]?((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(?:USDT)?\s*$/i);
  const n = match && Number(match[1].replaceAll(',', ''));
  return n > 0 && Number.isFinite(n) ? n : null;
}

function parsePosition(lines) {
  const boxes = lines.map(box => ({ ...box, text: box.text.normalize('NFKC').trim() }));
  const text = boxes.map(b => b.text).join('\n');
  const symbols = [...text.toUpperCase().matchAll(/\b([A-Z0-9]{1,28})[ /_-]*USDT\b/g)]
    .filter(m => /[A-Z]/.test(m[1]) && !['PRICE', 'MARGIN', 'PNL', 'VALUE', 'IN'].includes(m[1])).map(m => m[1] + 'USDT');
  // A cropped Binance chart can show only VOL(base) and VOL(USDT). Never infer entry from price lines.
  const volumeLabels = [...text.toUpperCase().matchAll(/\bVOL\s*\(\s*([A-Z0-9]{1,28})\s*\)/g)].map(m => m[1]);
  if (!symbols.length && volumeLabels.includes('USDT')) {
    for (const base of volumeLabels) {
      if (!['USDT', 'USDC', 'USD'].includes(base) && /[A-Z]/.test(base)) symbols.push(base + 'USDT');
    }
  }
  const long = /做多|多仓|开多|\blong\b|(?:^|\s)多(?:\s|$)/im.test(text);
  const short = /做空|空仓|开空|\bshort\b|(?:^|\s)空(?:\s|$)/im.test(text);
  const multiples = [...text.matchAll(/(?:^|[^\d.])(\d{1,3})\s*[x×倍](?![a-z0-9])/gim)];
  const leverage = multiples.length === 1 ? multiples[0] : null;
  const entryLabel = /开仓均价|开仓价格?|持仓均价|入场价格?|entry\s*price/i;
  if (new Set(symbols).size > 1 || text.match(new RegExp(entryLabel, 'gi'))?.length > 1) {
    throw new Error('发现多个仓位，请裁剪到一个 USDT 永续仓位后重试。');
  }
  function value(label) {
    const fields = boxes.filter(b => label.test(b.text));
    if (fields.length !== 1) return null;
    const [field] = fields;
    const tail = field.text.split(label).at(-1).replace(/\(\s*USDT\s*\)/ig, '');
    const inline = numberIn(tail);
    if (inline) return inline;
    if (/\d/.test(tail)) return null;
    // Prefer the number directly below the label in a column. Leave ambiguous cells blank.
    const numbers = boxes.filter(b => numberIn(b.text));
    const below = numbers.filter(b => {
      const dy = (b.y - field.y) / field.h;
      const overlap = Math.min(field.x + field.w, b.x + b.w) - Math.max(field.x, b.x);
      return dy > 0.55 && dy < 3.6 && overlap > 0.4 * Math.min(field.w, b.w);
    });
    const right = numbers.filter(b => Math.abs(b.y - field.y) < field.h * 0.55 && b.x >= field.x + field.w);
    const matches = [...below, ...right];
    return matches.length === 1 ? numberIn(matches[0].text) : null;
  }
  return {
    symbol: symbols[0] || '', side: long === short ? '' : long ? 'long' : 'short',
    entry: value(entryLabel), liquidation: value(/预估强平价|强平价格?|预估爆仓价|li(?:q\.?|quidation)\s*price/i),
    leverage: leverage && +leverage[1] > 0 && +leverage[1] <= 125 ? +leverage[1] : null
  };
}

let busy = false;
async function recognize(bytes) {
  if (process.platform !== 'darwin') throw new Error('本机识别需要 macOS 和 Swift，请手动填写仓位。');
  if (busy) throw new Error('正在识别另一张截图，请稍后重试。');
  busy = true;
  try {
    const lines = await new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/swift', [path.join(__dirname, 'position-ocr.swift')], {
        stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME }, timeout: 45000
      });
      let output = '';
      const fail = () => reject(new Error('无法识别截图，请确认已安装 Swift 或手动填写。'));
      child.on('error', fail);
      child.stdin.on('error', () => {});
      child.stdout.on('data', chunk => { output += chunk; });
      child.stdout.setEncoding('utf8');
      child.on('close', code => {
        if (code !== 0) return fail();
        try { resolve(JSON.parse(output)); } catch { fail(); }
      });
      child.stdin.end(bytes);
    });
    return parsePosition(lines);
  } finally { busy = false; }
}

module.exports = { readImage, parsePosition, recognize, maxBytes };
