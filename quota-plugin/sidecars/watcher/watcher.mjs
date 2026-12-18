import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MODEL = 'gemini-4-hydrogen-low';
const POLL_MS = 60_000;
const WINDOW_MS = 5 * 60 * 60_000;
const TOLERANCE_MS = 30_000;
const ATTEMPT_FILE = 'hello-attempted';

function run(command, args, cwd, signal, timeout = 30_000) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd, signal, timeout, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const detail = stderr.trim().split(/\r?\n/u)[0]?.slice(0, 240);
      reject(Object.assign(new Error(`${path.basename(command)} ${args[0]}: ${detail || error.code || error.signal || 'failed'}`), { code: error.code }));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

function agy(args, cwd, signal, timeout) {
  const cli = process.env.AGY_QUOTA_CLI || path.join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
  return run(cli, args, cwd, signal, timeout).catch(error => {
    if (error.code === 'ENOENT' && !process.env.AGY_QUOTA_CLI) {
      return run('agy.exe', args, cwd, signal, timeout);
    }
    throw error;
  });
}

export function readQuota(report, sampledAt = Date.now()) {
  if (report?.status !== 'SUCCESS' || report.command?.name !== 'usage') {
    throw new Error('agy usage did not return a quota report');
  }
  const groups = report.command.data?.groups;
  const group = Array.isArray(groups) && groups.find(entry => entry?.name === 'Gemini Models');
  const buckets = group?.buckets;
  const fiveHour = buckets?.find(bucket => bucket?.id === 'gemini-5h' && bucket.window === '5h');
  const weekly = buckets?.find(bucket => bucket?.id === 'gemini-weekly' && bucket.window === 'weekly');
  if (!fiveHour) return { status: 'missing' };
  const remaining = fiveHour.remaining_fraction;
  const resetAt = typeof fiveHour.reset_time === 'string' ? Date.parse(fiveHour.reset_time) : NaN;
  const details = { remaining, resetAt: Number.isFinite(resetAt) ? resetAt : null, sampledAt };
  if (fiveHour.disabled || weekly?.disabled || weekly?.remaining_fraction === 0 || remaining === 0) {
    return { ...details, status: 'exhausted' };
  }
  const weeklyRemaining = weekly?.remaining_fraction;
  const canStart = remaining === 1 && Number.isFinite(weeklyRemaining) && weeklyRemaining > 0 && weeklyRemaining <= 1;
  if (canStart && resetAt >= 0 && resetAt <= sampledAt) {
    return { ...details, status: 'idle-after-reset' };
  }
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 1 || !(resetAt > sampledAt)) {
    return { ...details, status: 'unknown' };
  }
  if (remaining < 1 || resetAt - sampledAt < WINDOW_MS - TOLERANCE_MS) {
    return { ...details, status: 'active', canStart };
  }
  if (canStart && resetAt - sampledAt <= WINDOW_MS + TOLERANCE_MS) {
    return { ...details, status: 'possible-idle', canStart };
  }
  return { ...details, status: 'unknown' };
}

export function confirmedIdle(previous, current) {
  if (previous?.status !== current.status) return false;
  const elapsed = current.sampledAt - previous.sampledAt;
  if (!(elapsed >= POLL_MS - 15_000 && elapsed < 2 * POLL_MS)) return false;
  if (current.status === 'idle-after-reset') return current.resetAt === previous.resetAt;
  if (current.status !== 'possible-idle') return false;
  const resetShift = current.resetAt - previous.resetAt;
  return resetShift > TOLERANCE_MS && Math.abs(resetShift - elapsed) <= TOLERANCE_MS;
}

async function getQuota(cwd, signal) {
  const output = await agy(['usage', '--json'], cwd, signal, 75_000).catch(error => {
    if (!/unexpected argument "usage"/u.test(error.message)) throw error;
    return agy(['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s'], cwd, signal);
  });
  return readQuota(JSON.parse(output));
}

export async function desktopOpen(signal, execute = run) {
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Tray mode destroys the window. Electron helpers and sidecars share the executable.
  const script = [
    '$session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId',
    '$rows = @(Get-CimInstance Win32_Process -Filter "Name=\'Antigravity.exe\' AND SessionId=$session" -ErrorAction Stop | Select-Object ProcessId,CommandLine)',
    'ConvertTo-Json -InputObject $rows -Compress',
  ].join('\n');
  for (let attempt = 0; ; attempt++) {
    try {
      const output = await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], undefined, signal, 15_000);
      return JSON.parse(output).some(({ ProcessId, CommandLine }) =>
        ProcessId !== process.pid && !!CommandLine?.trim() &&
        !/(?:^|\s)"?--(?:type|import|require|utility-sub-type|crashpad-handler|ms-enable-electron-run-as-node|run-as-node)(?:[=\s"]|$)/i.test(CommandLine) &&
        !/^(?:"[^"]+"|\S+)\s+(?:("[^"]+)|\S+)\.[cm]?js"?(?:\s|$)/i.test(CommandLine));
    } catch (error) {
      if (attempt || signal.aborted) throw error;
      await delay(500, undefined, { signal });
    }
  }
}

async function sendHello(dataDir, signal) {
  const settings = { useG1Credits: false, toolPermission: 'strict' };
  const output = await agy([
    '-p', 'hello', '--model', MODEL, '--output-format', 'json', '--print-timeout', '45s',
    '--disable-slash-commands', '--settings', JSON.stringify(settings),
  ], dataDir, signal, 60_000);
  const result = JSON.parse(output);
  if (result.status !== 'SUCCESS') throw new Error('The hello request did not complete');
}

async function loadAttempt(file) {
  let text;
  try { text = await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (text.startsWith('{')) {
    const record = JSON.parse(text);
    if (Number.isFinite(record.until) && Number.isInteger(record.count)) return record;
  }
  // Older installations stored just the attempt timestamp.
  const at = Date.parse(text.trim());
  return { phase: 'pending', count: 1, until: (Number.isFinite(at) ? at : (await stat(file)).mtimeMs) + WINDOW_MS + 2 * POLL_MS };
}

async function save(file, record) {
  const temp = file + '.' + process.pid + '.tmp';
  await writeFile(temp, JSON.stringify(record) + '\n');
  await rename(temp, file);
}

export function createMonitor(dataDir, signal, {
  desktop = desktopOpen, quota = getQuota, send = sendHello, now = Date.now, log = console.log, observe,
} = {}) {
  const file = path.join(dataDir, ATTEMPT_FILE);
  let previous, lastSuccess = null, lastMessage, lastLog = 0, idleSamples = 0;
  const report = message => {
    const time = now();
    observe?.({ time, message, lastSuccess, sample: previous });
    if (message !== lastMessage || time - lastLog >= 5 * POLL_MS || time < lastLog) {
      log(new Date(time).toISOString() + ' ' + message + ' last_success=' + (lastSuccess || 'none'));
      lastMessage = message;
      lastLog = time;
    }
  };
  return async function poll() {
    try {
      if (!await desktop(signal)) {
        previous = undefined;
        return report('Waiting for Antigravity Desktop.');
      }
      const current = await quota(dataDir, signal);
      const before = previous;
      previous = current;
      const idle = confirmedIdle(before, current);
      idleSamples = idle ? idleSamples + 1 : 1;
      if (!['missing', 'unknown'].includes(current.status)) lastSuccess = new Date(current.sampledAt).toISOString();
      const state = await loadAttempt(file);
      const time = now();
      // Full quota plus a single delayed reset timestamp is weak evidence.
      // Preserve the guard until actual usage or a stable countdown confirms a window.
      const fixed = ['possible-idle', 'active'].includes(before?.status) && before.resetAt === current.resetAt &&
        current.sampledAt - before.sampledAt >= 45_000 && current.sampledAt - before.sampledAt < 2 * POLL_MS;
      // A later active window can belong to ordinary usage. It must never
      // renew an old send guard or move its deadline forward.
      if (state && time < state.until && current.status === 'active' &&
          (current.remaining < 1 || (fixed && !['retry', 'failed'].includes(state.phase))) &&
          current.resetAt <= time + WINDOW_MS + TOLERANCE_MS && current.resetAt > time &&
          (state.phase !== 'confirmed' || current.resetAt < state.until)) {
        const until = Math.min(state.until, current.resetAt);
        await save(file, { phase: 'confirmed', count: 0, until, sentAt: state.sentAt ?? null });
        return report('Gemini five-hour quota: active, window confirmed. guard_until=' + new Date(until).toISOString());
      }
      // AGY sometimes rolls the previous deadline forward by exactly five
      // hours while the entire new allowance is still available.
      const anchor = state?.phase === 'confirmed' ? state.until : state?.phase === 'retry' ? state.anchor : null;
      const rollover = fixed && before.canStart && current.canStart &&
        Number.isFinite(anchor) && before.sampledAt >= anchor &&
        current.resetAt > time && (current.resetAt - anchor) % WINDOW_MS === 0;
      if (!idle && !rollover) {
        const details = current.status === 'active' && current.remaining === 1
          ? ' full reset=' + new Date(current.resetAt).toISOString() : '';
        return report('Gemini five-hour quota: ' + current.status + details);
      }
      // v0.1.2 could extend a confirmed record indefinitely. Require one
      // extra fresh observation before replacing such a legacy record.
      const staleLegacy = state?.phase === 'confirmed' && !('sentAt' in state) && idleSamples >= 3;
      const live = state && time < state.until && !staleLegacy;
      if (live && (state.phase !== 'retry' || time < state.retryAt)) {
        return report('Hello ' + state.phase + ' until ' + new Date(state.phase === 'retry' ? state.retryAt : state.until).toISOString());
      }
      if (!await desktop(signal) || signal.aborted || now() - current.sampledAt > TOLERANCE_MS) {
        previous = undefined;
        return report('Waiting for a fresh desktop and quota check.');
      }
      const count = live ? state.count + 1 : 1;
      const sentAt = now();
      const attempt = { phase: 'sending', count, sentAt, until: sentAt + WINDOW_MS + 2 * POLL_MS };
      if (rollover) attempt.anchor = anchor;
      await save(file, attempt);
      report('Sending hello with ' + MODEL + ' attempt=' + count);
      try {
        await send(dataDir, signal);
        attempt.phase = 'sent';
      } catch (error) {
        // Only pre-launch failures guarantee that no request reached Gemini.
        const rejected = ['ENOENT', 'EACCES', 'EPERM', 'EAGAIN', 'ENOEXEC'].includes(error.code);
        attempt.phase = rejected ? (count < 3 ? 'retry' : 'failed') : 'pending';
        if (attempt.phase === 'retry') attempt.retryAt = now() + count * POLL_MS;
        await save(file, attempt);
        return report('Hello ' + attempt.phase + ': ' + error.message);
      }
      await save(file, attempt);
      report('Hello sent. Awaiting quota confirmation.');
    } catch (error) {
      previous = undefined;
      if (!signal.aborted) report('Waiting to check again: ' + error.message);
    }
  };
}

export async function schedule(poll, signal, now = Date.now, sleep = delay) {
  while (!signal.aborted) {
    const started = now();
    await poll();
    const elapsed = now() - started;
    const wait = elapsed < 0 ? POLL_MS : POLL_MS - elapsed % POLL_MS;
    if (!signal.aborted) await sleep(wait, undefined, { signal });
  }
}

export async function watch(dataDir, signal, hooks = {}) {
  // A Windows named pipe is released by the OS even after a crash.
  const key = createHash('sha256').update(path.resolve(dataDir).toLowerCase()).digest('hex').slice(0, 24);
  const guard = createServer(socket => socket.destroy());
  const address = process.platform === 'win32' ? '\\\\.\\pipe\\agy-quota-' + key : path.join(dataDir, 'watcher.sock');
  await mkdir(dataDir, { recursive: true });
  await new Promise((resolve, reject) => {
    guard.once('error', reject);
    guard.listen({ path: address, exclusive: true }, resolve);
  });
  try {
    const { mode, ...options } = hooks;
    let snapshot;
    if (mode) {
      options.observe = event => { snapshot = { mode, pid: process.pid, ...event }; };
      if (mode === 'background') options.desktop = async () => !signal.aborted;
    }
    const poll = createMonitor(dataDir, signal, options);
    await schedule(async () => {
      await poll();
      if (snapshot && !signal.aborted) await save(path.join(dataDir, 'status.json'), snapshot);
    }, signal);
  } finally {
    await new Promise(resolve => guard.close(resolve));
  }
}

// AGY can retain a sidecar during a config reload. Yield the shared pipe
// while standalone mode owns this profile, even if the host keeps us alive.
export async function pluginLoop(dataDir, signal, hooks = {}) {
  const paused = () => existsSync(path.join(dataDir, 'background.enabled')) ||
    existsSync(path.join(dataDir, 'plugin.paused'));
  while (!signal.aborted) {
    if (paused()) {
      await delay(2000, undefined, { signal });
      continue;
    }
    const session = new AbortController();
    const check = setInterval(() => { if (paused()) session.abort(); }, 1000);
    try {
      await watch(dataDir, AbortSignal.any([signal, session.signal]), { ...hooks, mode:'plugin' });
    } catch (error) {
      if (signal.aborted) return;
      if (error.code === 'EADDRINUSE') await delay(2000, undefined, { signal });
      else if (!session.signal.aborted) throw error;
    } finally { clearInterval(check); }
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  try {
    if (process.platform !== 'win32') throw new Error('This sidecar requires Windows');
    if (process.argv[2] === '--check') {
      console.log(JSON.stringify(await getQuota(undefined, controller.signal)));
    } else {
      const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
      const desktopSuffix = path.join('antigravity', 'sidecar_data', 'agy-quota-timer', 'watcher', 'data');
      if (dataDir && path.normalize(dataDir).toLowerCase().endsWith(path.sep + desktopSuffix)) {
        await pluginLoop(dataDir, controller.signal);
      }
    }
  } catch (error) {
    if (!controller.signal.aborted) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
