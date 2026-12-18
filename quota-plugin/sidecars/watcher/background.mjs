import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { watch, sendBudget } from './watcher.mjs';

const root = path.join(os.homedir(), '.gemini', 'antigravity', 'sidecar_data', 'agy-quota-timer', 'watcher');
export const data = path.join(root, 'data');
export const marker = path.join(data, 'background.enabled');
const file = path.join(root, 'logs', 'background.log');
function log(line) {
  if (existsSync(file) && statSync(file).size >= 1024 * 1024) renameSync(file, file + '.1');
  appendFileSync(file, line + '\n');
}

function read(name) {
  try { return JSON.parse(readFileSync(path.join(data, name), 'utf8')); }
  catch { return {}; }
}
const local = value => value ? new Date(value).toLocaleString('zh-CN', {hour12:false}) : '—';
export function status() {
  const { mode, pid, time, lastSuccess, nextAt, sample, message } = read('status.json');
  const record = read('hello-attempted');
  let budget;
  try { budget = sendBudget(record); } catch { budget = null; }
  let alive = false;
  if (pid) { try { process.kill(pid, 0); alive = true; } catch {} }
  const paused = !existsSync(marker) && existsSync(path.join(data,'plugin.paused'));
  const sending = record.phase === 'sending' && alive && Date.now() - record.sentAt < 195000;
  const state = paused ? '已暂停' : !alive ? '等待后台心跳' : sending ? '发送中' : Date.now() - time > 180000 ? '心跳过期' : '运行中';
  const outcome = {sent:'CLI 发送成功', timeout:'发送超时，结果待核实', failed:'启动失败',
    limited:'限流后复查', unknown:'结果待核实', sending:sending ? '发送中' : '发送结果待核实'}[record.outcome] || '旧记录，发送结果未知';
  const timer = sample?.remaining < 1 && sample?.resetAt > Date.now() ? '已观察到额度消耗' :
    record.evidence === 'countdown' && record.until > Date.now() ? '已观察到固定倒计时' : '待核实';
  const percent = Number.isFinite(sample?.remaining) ? (sample.remaining * 100).toFixed(4) + '%' : '—';
  const lines = [
    'AGY Quota Trigger    ' + state,
    '最近实例    ' + ({background:'独立后台', plugin:'桌面插件'}[mode] || '—') + '   PID ' + (pid || '—'),
    '最近心跳    ' + local(time),
    '成功查询    ' + local(lastSuccess),
    '下次查询    ' + (alive && !paused ? local(nextAt) : '—'),
    '五小时剩余  ' + percent,
    '重置时间    ' + local(sample?.resetAt),
    '上次尝试    ' + local(record.sentAt) + '   ' + (record.sentAt ? outcome : '—') +
      (record.count ? '  第 ' + record.count + ' 次' : ''),
    '额度计时    ' + timer,
    !budget ? '发送记录异常，暂停发送' : '发送尝试    近 1 小时 ' + budget.hour + '/3    近 24 小时 ' + budget.day + '/18' +
      (budget.until ? '    最早恢复 ' + local(budget.until) : ''),
    '最近事件    ' + (message || '等待首次采样'),
    '日志目录    ' + path.dirname(file),
  ];
  return lines.join('\n');
}

async function run() {
  if (!existsSync(marker)) return;
  process.title = 'AGY Quota Trigger - background';
  const generation = readFileSync(marker, 'utf8');
  const controller = new AbortController();
  if (process.argv[2] === '--tray') {
    process.stdin.once('end', () => controller.abort());
    process.stdin.on('error', () => controller.abort());
    process.stdin.resume();
  }
  const timer = setInterval(() => {
    try { if (readFileSync(marker, 'utf8') === generation) return; } catch {}
    controller.abort();
  }, 1000);
  try {
    await mkdir(path.dirname(file), { recursive:true });
    log(new Date().toISOString() + ' Background starting PID=' + process.pid);
    while (!controller.signal.aborted) {
      try {
        await watch(data, controller.signal, { mode:'background', log });
        break;
      } catch (error) {
        if (controller.signal.aborted) break;
        log(new Date().toISOString() + ' ' + (error.code || error.message) + ' retrying');
        await delay(error.code === 'EADDRINUSE' ? 5000 : 30000, undefined, { signal:controller.signal })
          .catch(err => { if (!controller.signal.aborted) throw err; });
      }
    }
  } finally {
    clearInterval(timer);
    if (process.argv[2] === '--tray') process.stdin.destroy();
  }
}

if (import.meta.main) {
  if (['--run','--tray'].includes(process.argv[2])) await run();
  else if (process.argv[2] === '--panel') {
    const show = () => console.log(Buffer.from(status().replaceAll('\n','\r\n')).toString('base64'));
    const timer = setInterval(show, 5000);
    const stop = () => { clearInterval(timer); process.stdin.destroy(); };
    process.stdout.on('error', stop);
    process.stdin.on('end', stop);
    process.stdin.on('error', stop);
    process.stdin.resume();
    show();
  }
  else if (process.argv[2] === '--live') {
    process.title = 'AGY Quota Trigger';
    const show = () => { console.clear(); console.log(status() + '\n\n每 5 秒刷新，关闭此窗口后后台继续运行。'); };
    show();
    setInterval(show, 5000);
  } else console.log(status());
}
