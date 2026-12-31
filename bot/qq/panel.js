'use strict';

const get = id => document.getElementById(id);
const labels = {
  idle: '尚未连接', loading: '正在获取二维码…', scan: '等待手机 QQ 扫码',
  connecting: '正在连接腾讯网关…', online: 'QQ 已连接', waiting: '连接中断', error: '连接失败'
};
let timer, sequence = 0;
let editingThreshold = false;
async function refresh(action = 'status', data = {}) {
  const id = ++sequence;
  clearTimeout(timer);
  try {
    const result = await fetch('/' + action, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const payload = await result.json();
    if (!result.ok) throw new Error(payload.error || '保存设置失败');
    const { phase, warning, bound, group, image, pin, monitor, threshold } = payload;
    if (id !== sequence) return;
    get('status').textContent = labels[phase];
    get('qr').hidden = !image;
    if (image && get('qr').src !== image) get('qr').src = image;
    if (!image) get('qr').removeAttribute('src');
    get('connect').hidden = bound || !['idle', 'error'].includes(phase);
    get('cancel').hidden = !['scan', 'loading'].includes(phase);
    get('retry').hidden = !bound || phase !== 'error';
    get('disconnect').hidden = !bound;
    get('create').hidden = bound;
    get('pin').hidden = !pin;
    get('pin').textContent = pin ? '绑定 ' + pin : '';
    get('tip').textContent = pin ? '私聊机器人发送上面的完整口令，完成身份验证。口令每两分钟更新。' :
      bound ? '仅绑定账号可以私聊操作。凭证保存在本机，请勿分享。' :
      '用本人手机 QQ 扫码，选择一个专用机器人并确认授权。请勿转发二维码。';
    get('group').textContent = group ? '已开放一个群，群成员都可以 @机器人 查询和提问。' : '群聊控制已关闭，默认仅限本人私聊。';
    get('error').textContent = warning;
    if (!editingThreshold || action === 'monitor-threshold') {
      get('monitor-threshold').value = threshold;
      editingThreshold = false;
    }
    if (action === 'monitor-threshold') get('monitor-settings-status').textContent = '已保存，立即生效。';
    const coverage = monitor?.coverage || [];
    const total = coverage.reduce((sum, item) => sum + item.total, 0);
    const ready = coverage.reduce((sum, item) => sum + item.ready, 0);
    const count = coverage.reduce((sum, item) => sum + item.count, 0);
    get('market-monitor').textContent = monitor
      ? `滚动 5 分钟上涨 ≥${monitor.threshold}% · 每 10 秒采样 · 已就绪 ${ready}/${total}，已取价 ${count} · ` +
        (monitor.errors.length ? monitor.errors.join('、') : ready < total ? '部分合约预热中' : '运行中')
      : '等待 QQ 机器人启动';
    const alert = monitor?.lastAlert;
    get('market-monitor-alert').textContent = alert
      ? `最近预警 ${alert.symbol} +${alert.change.toFixed(2)}% · ${monitor.delivery}` : '暂无本轮预警';
    get('alert-analysis').textContent = alert?.analysis || '';
  } catch (error) {
    if (id === sequence && action === 'monitor-threshold') {
      get('monitor-settings-status').textContent = error.message || '保存失败';
    } else if (id === sequence) {
      get('qr').hidden = get('pin').hidden = true;
      get('status').textContent = '本机 QQ 服务离线';
      get('error').textContent = '请检查 QQ 服务是否运行。';
    }
  } finally {
    if (id === sequence) timer = setTimeout(refresh, 2000);
  }
}

for (const action of ['connect', 'cancel', 'disconnect', 'retry']) {
  get(action).onclick = () => {
    if (action === 'disconnect' && !confirm('断开 QQ 并删除本机凭证？模拟盘将保持原状态。')) return;
    refresh(action);
  };
}
get('monitor-threshold').addEventListener('input', () => {
  editingThreshold = true;
  get('monitor-settings-status').textContent = '';
});
get('monitor-settings').addEventListener('submit', event => {
  event.preventDefault();
  refresh('monitor-threshold', { threshold: get('monitor-threshold').valueAsNumber });
});
refresh();
