import { appendFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { watch } from './watcher.mjs';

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
  const { mode, pid, time, lastSuccess, sample, message } = read('status.json');
  const record = read('hello-attempted');
  let alive = false;
  if (pid) { try { process.kill(pid, 0); alive = true; } catch {} }
  const paused = !existsSync(marker) && existsSync(path.join(data,'plugin.paused'));
  const state = paused ? '已暂停' : !alive ? '已停止或正在启动' : Date.now() - time > 180000 ? '心跳过期' : '运行中';
  const percent = Number.isFinite(sample?.remaining) ? (sample.remaining * 100).toFixed(4) + '%' : '—';
  const lines = [
    'AGY Quota Trigger    ' + state,
    '最近实例    ' + ({background:'独立后台', plugin:'桌面插件'}[mode] || '—') + '   PID ' + (pid || '—'),
    '最近心跳    ' + local(time),
    '成功查询    ' + local(lastSuccess),
    '五小时剩余  ' + percent,
    '重置时间    ' + local(sample?.resetAt),
    '上次尝试    ' + local(record.sentAt) + '   ' + (record.phase || '—'),
    '最近事件    ' + (message || '等待首次采样'),
    '日志目录    ' + path.dirname(file),
  ];
  return lines.join('\n');
}

async function run() {
  if (!existsSync(marker)) return;
  process.title = 'AGY Quota Trigger - background';
  console.log('AGY Quota Trigger | Background worker | Minimize to keep running');
  console.log('Logs:', file);
  const generation = readFileSync(marker, 'utf8');
  const controller = new AbortController();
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
        await delay(error.code === 'EADDRINUSE' ? 5000 : 30000);
      }
    }
  } finally { clearInterval(timer); }
}

if (import.meta.main) {
  if (process.argv[2] === '--run') await run();
  else if (process.argv[2] === '--live') {
    process.title = 'AGY Quota Trigger';
    const show = () => { console.clear(); console.log(status() + '\n\n每 5 秒刷新，关闭此窗口后后台继续运行。'); };
    show();
    setInterval(show, 5000);
  } else console.log(status());
}
