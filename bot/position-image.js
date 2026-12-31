'use strict';

const { mergeCard } = require('./position-vision');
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

const entryLabel = /开仓均价|开仓价格?|持仓均价|入场价格?|entry\s*price/i;
const liquidationLabel = /预估强平价格?|强平价格?|预估爆仓价|li(?:q\.?|quidation)\s*price/i;
const multiple = '发现多个仓位，请裁剪到一个 USDT 永续仓位后重试。';

function positionArea(boxes) {
  const header = /(?:持有仓位|当前持仓|持仓|positions)\s*\(\s*(\d+)\s*\)/i;
  const tabs = boxes.filter(b => header.test(b.text));
  if (!tabs.length) return boxes;
  const [tab] = tabs;
  const count = Number(tab.text.match(header)[1]);
  if (tabs.length > 1 || count > 1) throw new Error(multiple);
  if (!count) throw new Error('截图显示持仓数量为 0，请核对持仓页面。');
  // Vision returns columns in reading order, not necessarily top to bottom.
  if (!Number.isFinite(tab.y) || !tab.h) return boxes.slice(boxes.indexOf(tab) + 1);
  // A thumbnail inside chat may have larger surrounding messages below it.
  return boxes.filter(b => b.y > tab.y + tab.h / 2 && b.h <= 2.6 * tab.h &&
    (!Number.isFinite(tab.x) || b.x + (b.w || 0) >= tab.x - tab.w / 8));
}

function contracts(text) {
  const symbols = [];
  for (const match of text.toUpperCase().matchAll(/\b([A-Z0-9]{1,28})[ /_-]*USDT\b/g)) {
    const base = match[1];
    if (!/[A-Z]/.test(base) || ['PRICE', 'MARGIN', 'PNL', 'VALUE', 'IN'].includes(base)) continue;
    // Vision can read a zero margin as "O USDT". Accept a one-letter O only with contract context.
    if (base === 'O' && !/永续|PERP|全仓|逐仓|CROSS|ISOLATED|LONG|SHORT|O[/_-]USDT/i.test(text)) continue;
    symbols.push(base + 'USDT');
  }
  return symbols;
}

// Match one price cell. A number elsewhere in a row (e.g. the mark) must not fill a missing column.
function cell(boxes, field, label, priceRow = false) {
  if (!field) return null;
  const tail = field.text.split(label).at(-1).replace(/\(\s*USDT\s*\)/ig, '');
  const inline = numberIn(tail);
  if (inline) return inline;
  if (/\d/.test(tail) && !(priceRow && /^[（(《<]/.test(tail.trim()))) return null;
  function price(text) {
    // Only repair an unambiguous decimal comma in a zero-fraction quote, never '1,234'.
    if (priceRow && /^0,\d{3}$/.test(text)) return null;
    return numberIn(priceRow ? text.replace(/^0,(\d{4,})$/, '0.$1') : text);
  }
  const matches = boxes.filter(b => {
    if (!price(b.text)) return false;
    const dy = (b.y - field.y) / field.h;
    const overlap = Math.min(field.x + field.w, b.x + b.w) - Math.max(field.x, b.x);
    if (dy > 0.55 && dy < 3.6 && overlap > 0.4 * Math.min(field.w, b.w)) return true;
    return !priceRow && Math.abs(dy) < 0.55 && b.x >= field.x + field.w;
  });
  return matches.length === 1 ? price(matches[0].text) : null;
}

const fuzzyEntry = /^开.[价價發]格/;
const markLabel = /(?:标记价格?|.记价格|mark\s*price)/i;
function priceColumns(boxes) {
  const liq = boxes.find(b => liquidationLabel.test(b.text));
  if (!liq?.h) return;
  const row = boxes.filter(b => Math.abs(b.y - liq.y) < liq.h * 0.55 && b.x < liq.x).sort((a, b) => a.x - b.x);
  // Tiny thumbnails often damage a character in 开仓价格 or 标记价格. Require all three aligned labels.
  const entry = row.find(b => entryLabel.test(b.text) || fuzzyEntry.test(b.text));
  const mark = row.find(b => markLabel.test(b.text));
  if (!entry || !mark || entry.x >= mark.x) return;
  return { entry, mark };
}

function parsePosition(lines, { snapshot = false } = {}) {
  const boxes = positionArea(lines.map(box => ({ ...box, text: box.text.normalize('NFKC').trim() })));
  const text = boxes.map(b => b.text).join('\n');
  const symbols = boxes.flatMap(b => contracts(b.text));
  // A cropped Binance chart can show only VOL(base) and VOL(USDT). Never infer entry from price lines.
  const volumeLabels = [...text.toUpperCase().matchAll(/\bVOL\s*\(\s*([A-Z0-9]{1,28})\s*\)/g)].map(m => m[1]);
  if (!symbols.length && volumeLabels.includes('USDT')) {
    for (const base of volumeLabels) {
      if (!['USDT', 'USDC', 'USD'].includes(base) && /[A-Z]/.test(base)) symbols.push(base + 'USDT');
    }
  }
  const entries = boxes.filter(b => entryLabel.test(b.text));
  const liquidations = boxes.filter(b => liquidationLabel.test(b.text));
  if (new Set(symbols).size > 1 || text.match(new RegExp(entryLabel, 'gi'))?.length > 1 ||
      liquidations.length > 1) throw new Error(multiple);
  const columns = priceColumns(boxes);
  if (columns && entries.length && columns.entry !== entries[0]) throw new Error(multiple);
  const entry = columns ? cell(boxes, columns.entry, entries.length ? entryLabel : fuzzyEntry, true) :
    cell(boxes, entries[0], entryLabel);
  const liquidation = cell(boxes, liquidations[0], liquidationLabel, Boolean(columns));
  const multiples = [...text.matchAll(/(?:^|[^\d.])(\d{1,3})\s*[x×倍](?![a-z0-9])/gim)];
  const leverage = multiples.length === 1 ? Number(multiples[0][1]) : null;
  const long = /做多|多仓|\blong\b|(?:^|\s)多(?:\s|$)|^多(?=[A-Z0-9]+USDT)/im.test(text);
  const short = /做空|空仓|\bshort\b|(?:^|\s)空(?:\s|$)|^空(?=[A-Z0-9]+USDT)/im.test(text);
  const data = {
    symbol: symbols[0] || '', side: long === short ? '' : long ? 'long' : 'short',
    entry, liquidation, leverage: leverage > 0 && leverage <= 125 ? leverage : null
  };
  // A blurred side badge needs two agreeing signals. Never use the order buttons or profit alone.
  if (columns && !(long && short) && entry && liquidation) {
    const mark = cell(boxes, columns.mark, markLabel, true);
    const pnl = boxes.filter(b => b.y < columns.entry.y && b.y > columns.entry.y - 7 * columns.entry.h &&
      Math.abs(b.x - columns.entry.x) < columns.entry.w / 2 && /^[+\-−]/.test(b.text) && numberIn(b.text.slice(1)));
    if (pnl.length === 1 && mark && mark !== entry && mark !== liquidation) {
      const gain = pnl[0].text.startsWith('+');
      const isLong = mark > liquidation;
      const longFromPnl = gain ? mark > entry : mark < entry;
      const direction = isLong ? 'long' : 'short';
      if (longFromPnl === isLong && (!data.side || data.side === direction)) {
        if (!data.side) {
          data.side = direction;
          data.sideInferred = true;
        }
        if (snapshot) {
          const amount = numberIn(pnl[0].text.slice(1));
          const mode = /全仓|cross/i.test(text) ? 'cross' : /逐仓|isolated/i.test(text) ? 'isolated' : null;
          data.snapshot = { mark, pnl: gain ? amount : -amount, mode };
        }
      }
    }
  }
  return data;
}

// Bound the crop to the contract heading and the three aligned price columns.
// Do not send full images, unrelated charts, multiple cards or account headers.
function cardBounds(lines) {
  const boxes = positionArea(lines.map(b => ({ ...b, text: b.text.normalize('NFKC').trim() })));
  const columns = priceColumns(boxes);
  if (!columns) return;
  const { entry, mark } = columns;
  const liq = boxes.find(b => liquidationLabel.test(b.text));
  const heading = boxes.filter(b => contracts(b.text).length && b.y < entry.y &&
    b.y > entry.y - 15 * entry.h && Math.abs(b.x - entry.x) < entry.w / 2)
    .sort((a, b) => b.y - a.y)[0];
  if (!heading || heading.y > entry.y - 2 * entry.h) return;
  const span = liq.x + liq.w - entry.x;
  if (span < 0.15 || mark.x - entry.x < span * 0.15 || liq.x - mark.x < span * 0.15) return;
  const x = Math.max(0, Math.min(heading.x, entry.x) - 0.055 * span);
  const y = Math.max(0, heading.y - 0.9 * heading.h);
  const right = Math.min(1, liq.x + liq.w + 0.04 * span);
  const bottom = Math.min(1, entry.y + 4 * entry.h);
  if (bottom - y > 0.7 || (right - x) * (bottom - y) > 0.6) return;
  if (lines.some(b => b.y >= y && b.y <= bottom && b.x < right && b.x + b.w > x &&
      /UID|余额|可用|账号|二维码|密钥|密码|验证码|地址|balance|@|https?:|(?:\d[ -]?){12}/i.test(b.text))) return;
  return [x, y, right - x, bottom - y];
}

function runVision(bytes, crop) {
  return new Promise((resolve, reject) => {
    const args = [path.join(__dirname, 'position-ocr.swift'), ...(crop || []).map(String)];
    const child = spawn('/usr/bin/swift', args, {
      stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME }, timeout: 45000
    });
    const chunks = [];
    const fail = () => reject(new Error('无法识别截图，请确认已安装 Swift 或手动填写。'));
    child.on('error', fail);
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('close', code => {
      if (code !== 0) return fail();
      const output = Buffer.concat(chunks);
      if (crop) return output.length <= maxBytes && output.subarray(0, png.length).equals(png) ? resolve(output) : fail();
      try { resolve(JSON.parse(output)); } catch { fail(); }
    });
    child.stdin.end(bytes);
  });
}

let busy = false;
async function recognize(bytes, readCard) {
  if (process.platform !== 'darwin') throw new Error('本机识别需要 macOS 和 Swift，请手动填写仓位。');
  if (busy) throw new Error('正在识别另一张截图，请稍后重试。');
  busy = true;
  let local, crop;
  try {
    const lines = await runVision(bytes);
    local = parsePosition(lines, { snapshot: Boolean(readCard) });
    if (!readCard) return local;
    const bounds = cardBounds(lines);
    if (!bounds) return { ...local, visionSkipped: true };
    try { crop = await runVision(bytes, bounds); }
    catch { return { ...local, visionSkipped: true }; }
  } finally { busy = false; }
  try { return mergeCard(local, await readCard(crop)); }
  catch { return { ...local, visionSkipped: true }; }
}

module.exports = { readImage, parsePosition, recognize, maxBytes, cardBounds };
