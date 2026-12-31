'use strict';

if (location.origin === 'http://127.0.0.1:8768') {
  const element = id => document.getElementById('position-' + id);
  const panel = element('review'), form = element('form'), upload = element('file');
  const preview = element('preview'), status = element('status'), submit = element('submit');
  const result = element('result');
  let revision = 0, timer;

  function invalidate() {
    revision++;
    clearTimeout(timer);
    result.hidden = true;
    result.firstElementChild.textContent = result.lastElementChild.textContent = '';
    status.textContent = '';
    status.classList.remove('error');
    submit.disabled = false;
  }
  function clear() {
    invalidate();
    form.reset();
    if (preview.src) URL.revokeObjectURL(preview.src);
    preview.removeAttribute('src');
    preview.hidden = true;
  }
  async function send(action, body, type, onSuccess) {
    const version = revision;
    submit.disabled = true;
    try {
      const response = await fetch('/api/position/' + action, {
        method: 'POST', headers: { 'Content-Type': type }, body, signal: AbortSignal.timeout(60000)
      });
      const data = await response.json();
      if (version !== revision) return;
      if (!response.ok) {
        status.classList.add('error');
        status.textContent = data.error || '请求失败，请重试。';
      } else onSuccess(data);
    } catch {
      if (version !== revision) return;
      status.classList.add('error');
      status.textContent = '请检查本机服务。识别不可用时可手动填写。';
    } finally {
      if (version === revision) submit.disabled = false;
    }
  }
  function loadImage(file) {
    if (!file) return;
    panel.open = true;
    clear();
    if (!['image/jpeg', 'image/png'].includes(file.type) || file.size > 8 * 1024 * 1024) {
      status.textContent = '请选择 8 MB 以内的 PNG 或 JPEG 图片。';
      return;
    }
    preview.src = URL.createObjectURL(file);
    preview.hidden = false;
    status.textContent = '正在本机识别截图，首次启动可能需要数十秒…';
    send('recognize', file, file.type, data => {
      for (const key of ['symbol', 'side', 'entry', 'liquidation', 'leverage']) {
        const value = data[key];
        form.elements[key].value = typeof value === 'number'
          ? value.toLocaleString('en-US', { useGrouping: false, maximumSignificantDigits: 16 }) : value || '';
      }
      if (data.sideInferred) {
        status.textContent = '方向由图中标记价、强平价和盈亏交叉推算，请重点核对多空。';
        return;
      }
      status.textContent = data.symbol && data.side && data.entry
        ? '请对照截图逐项核对，有误可直接修改。' : '有字段未能识别，请对照截图补全合约、方向和开仓均价。';
    });
  }
  upload.onchange = () => loadImage(upload.files[0]);
  document.addEventListener('paste', event => {
    if (!document.getElementById('assistant').contains(event.target) && !(panel.open && event.target === document.body)) return;
    const files = event.clipboardData.files;
    if (!files.length) return;
    event.preventDefault();
    if (files.length === 1) loadImage(files[0]);
    else { clear(); panel.open = true; status.textContent = '请一次粘贴一张单仓截图。'; }
  });
  element('fields').oninput = invalidate;
  element('clear').onclick = clear;
  window.addEventListener('pagehide', clear);
  form.onsubmit = event => {
    event.preventDefault();
    if (submit.disabled) return;
    invalidate();
    status.textContent = '正在核对合约、标记价和三个周期的已收盘 K 线…';
    send('analyze', JSON.stringify(Object.fromEntries(new FormData(form))), 'application/json', data => {
      const expire = () => {
        invalidate();
        status.textContent = '行情已过期，请核对仓位后重新分析。';
      };
      const remaining = data.expiresAt - Date.now();
      if (!(remaining > 0)) return expire();
      status.textContent = '';
      result.firstElementChild.textContent = data.title;
      result.lastElementChild.textContent = data.detail;
      result.hidden = false;
      timer = setTimeout(expire, remaining);
    });
  };
  panel.hidden = false;
}
