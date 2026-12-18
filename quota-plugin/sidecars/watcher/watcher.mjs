import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, writeFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const MODEL = 'gemini-4-hydrogen-low';
const POLL_MS = 60_000;
const WINDOW_MS = 5 * 60 * 60_000;
const TOLERANCE_MS = 30_000;
const ATTEMPT_FILE = 'hello-attempted';
const HOUR = 60 * POLL_MS;
const DAY = 24 * HOUR;

// Half-open rolling windows (now - span, now]. Count the reservation even
// when the CLI times out or the machine shuts down during a send.
export function sendBudget(record, time = Date.now()) {
  const history = record && 'attempts' in record ? record.attempts :
    (Number.isFinite(record?.sentAt) ? [record.sentAt] : []);
  if (!Array.isArray(history) || !history.every(at => Number.isSafeInteger(at) && at >= 0 && at < 8640000000000000 - DAY)) {
    throw new Error('Invalid send history');
  }
  const attempts = history.filter(at => at > time - DAY).sort((a,b) => a-b);
  const hourly = attempts.filter(at => at > time - HOUR);
  const until = Math.max(hourly.length >= 3 ? hourly.at(-3) + HOUR : 0,
    attempts.length >= 18 ? attempts.at(-18) + DAY : 0);
  return { attempts, hour:hourly.length, day:attempts.length, until };
}

async function upgradeHistory(dataDir, record, time) {
  const attempts = Number.isFinite(record.sentAt) ? [record.sentAt] : [];
  // Versions before 0.4 stored only the latest attempt in the state file.
  if (path.basename(dataDir) === 'data') {
    for (const name of ['background.log.1', 'background.log', 'sidecar.log']) {
      const logFile = path.join(dataDir, '..', 'logs', name);
      if (!existsSync(logFile)) continue;
      const log = await readFile(logFile, 'utf8');
      for (const match of log.matchAll(/^(\S+) Sending hello with /gm)) {
        const at = Date.parse(match[1]);
        if (at > time - DAY && !attempts.some(t => Math.abs(t - at) < 5000)) attempts.push(at);
      }
    }
  }
  record.attempts = sendBudget({attempts}, time).attempts;
  await save(path.join(dataDir, ATTEMPT_FILE), record);
}
const limited = text => /\b429\b|too many requests|rate[_ -]?limit(?:ed| exceeded)?\b|请求过于频繁/i.test(text);
const timedOut = text => /timed?[_ -]?out|deadline[_ -]exceeded/i.test(text);

export function nextCheckAt(time, deadline) {
  const left = deadline - time;
  if (!(left > 0)) return time + POLL_MS;
  // Stop at each cadence boundary, including a reset between polling slots.
  for (const [threshold, interval] of [[60, 30], [10, 10], [0, 2]]) {
    if (left > threshold * POLL_MS) {
      return Math.min(time + interval * POLL_MS, deadline - threshold * POLL_MS);
    }
  }
}

function run(command, args, cwd, signal, timeout = 30_000) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      cwd, signal, timeout, encoding: 'utf8', windowsHide: true,
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const detail = (limited(stderr + stdout) ? '429 rate limited' : stderr.trim().split(/\r?\n/u)[0]?.slice(0, 240));
      const timeoutError = !signal?.aborted && ((error.signal === 'SIGTERM' && child.killed) || timedOut(stderr + stdout));
      reject(Object.assign(new Error(`${path.basename(command)} ${args[0]}: ${detail || error.code || error.signal || 'failed'}`), { code: timeoutError ? 'ETIMEDOUT' : error.code }));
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

function consecutive(previous, current) {
  if (!previous) return false;
  const elapsed = current.sampledAt - previous.sampledAt;
  // The scheduler waits a minute before starting the next CLI process.
  // Credit time actually spent probing, while bounding sleep/resume gaps.
  const latency = Math.min(105_000, Math.max(0, current.probeMs || 0));
  return elapsed >= POLL_MS - 15_000 && elapsed < 2 * POLL_MS + latency;
}

export function confirmedIdle(previous, current) {
  if (previous?.status !== current.status || !consecutive(previous, current)) return false;
  const elapsed = current.sampledAt - previous.sampledAt;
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
  const result = JSON.parse(output);
  if (result?.status !== 'SUCCESS' && limited(output)) throw new Error('429 rate limited');
  return readQuota(result);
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

export async function sendHello(dataDir, signal, execute = agy) {
  const settings = { useG1Credits: false, toolPermission: 'strict' };
  const output = await execute([
    '-p', 'hello', '--model', MODEL, '--output-format', 'json', '--print-timeout', '180s',
    '--disable-slash-commands', '--settings', JSON.stringify(settings),
  ], dataDir, signal, 195_000);
  let result;
  try { result = JSON.parse(output); } catch { /* CLI may emit plain text on failure. */ }
  if (result?.status === 'SUCCESS') return;
  if (limited(output)) throw new Error('429 rate limited');
  if (timedOut(output)) throw new Error('Hello timeout');
  throw new Error('The hello request did not complete');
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
  await writeFile(temp, JSON.stringify(record) + '\n', { flush: path.basename(file) !== 'status.json' });
  // A Windows file reader can briefly block atomic replacement.
  for (let retry = 0; ; retry++) {
    try { await rename(temp, file); return; }
    catch (error) {
      if (retry >= 5 || !['EPERM','EBUSY','EACCES'].includes(error.code)) throw error;
      await delay(40 * 2 ** retry);
    }
  }
}

export function createMonitor(dataDir, signal, {
  desktop = desktopOpen, quota = getQuota, send = sendHello, now = Date.now, log = console.log, observe,
} = {}) {
  const file = path.join(dataDir, ATTEMPT_FILE);
  const cooldown = path.join(dataDir, 'quota-backoff.json');
  const boundary = path.join(dataDir, 'quota-boundary.json');
  let observed;
  let previous, lastSuccess = null, lastMessage, lastLog = 0, idleSamples = 0, fullSamples = 0;
  const report = (message, nextAt = now() + POLL_MS) => {
    const time = now();
    observe?.({ time, message, lastSuccess, sample: previous, nextAt });
    if (message !== lastMessage || time - lastLog >= 5 * POLL_MS || time < lastLog) {
      log(new Date(time).toISOString() + ' ' + message + ' last_success=' + (lastSuccess || 'none'));
      lastMessage = message;
      lastLog = time;
    }
    return nextAt;
  };
  const backoff = async (prior, message) => {
    previous = undefined;
    const minutes = Math.min(30, (prior?.minutes || 2.5) * 2);
    const until = now() + minutes * POLL_MS;
    await save(cooldown, { minutes, until });
    return report(message + ' Rate limited, retry in ' + minutes + ' min.', until);
  };
  return async function poll() {
    let prior;
    try {
      if (existsSync(cooldown)) {
        prior = JSON.parse(await readFile(cooldown, 'utf8'));
        if (prior.until > now()) {
          previous = undefined;
          return report('Rate limit cooldown.', prior.until);
        }
      }
      const started = now();
      if (!await desktop(signal)) {
        previous = undefined;
        return report('Waiting for Antigravity Desktop.');
      }
      const current = await quota(dataDir, signal);
      current.probeMs = now() - started;
      if (prior) await unlink(cooldown);
      const before = previous;
      previous = current;
      const idle = confirmedIdle(before, current);
      idleSamples = idle ? idleSamples + 1 : 1;
      if (!['missing', 'unknown'].includes(current.status)) lastSuccess = new Date(current.sampledAt).toISOString();
      const state = await loadAttempt(file);
      const time = now();
      if (state && !('attempts' in state)) await upgradeHistory(dataDir, state, time);
      // A manual request can establish a window before the first automated send.
      // Remember its boundary independently of the duplicate-send guard.
      if (observed === undefined) {
        observed = existsSync(boundary) ? JSON.parse(await readFile(boundary, 'utf8')).resetAt : null;
      }
      if (Number.isFinite(current.remaining) && current.remaining >= 0 && current.remaining < 1 &&
          current.resetAt > time && current.resetAt <= time + WINDOW_MS &&
          current.resetAt !== observed) {
        await save(boundary, {resetAt:current.resetAt});
        observed = current.resetAt;
      }
      // Full quota plus a single delayed reset timestamp is weak evidence.
      // Preserve the guard until actual usage or a stable countdown confirms a window.
      const fresh = consecutive(before, current);
      const fixed = fresh && ['possible-idle', 'active'].includes(before.status) && before.resetAt === current.resetAt;
      const full = current.canStart && current.resetAt > time && current.resetAt <= time + WINDOW_MS + TOLERANCE_MS;
      const slowMoving = fresh && current.probeMs > TOLERANCE_MS &&
        Math.abs((current.resetAt - before.resetAt) - (current.sampledAt - before.sampledAt)) <= TOLERANCE_MS;
      const consistent = fresh && before.canStart && (fixed || idle || (before.status === current.status &&
        (Math.abs(before.resetAt - current.resetAt) <= TOLERANCE_MS || slowMoving)));
      fullSamples = full ? (consistent ? fullSamples + 1 : 1) : 0;
      // A later active window can belong to ordinary usage. It must never
      // renew an old send guard or move its deadline forward.
      if (state && time < state.until && current.status === 'active' &&
          (current.remaining < 1 || (fixed && state.phase === 'sent')) &&
          current.resetAt <= time + WINDOW_MS + TOLERANCE_MS && current.resetAt > time &&
          (state.phase !== 'confirmed' || current.resetAt < state.until)) {
        const until = Math.min(state.until, current.resetAt);
        await save(file, { ...state, phase: 'confirmed', until, sentAt: state.sentAt ?? null,
          evidence: current.remaining < 1 ? 'usage' : 'countdown' });
        return report('Gemini five-hour quota: active, window confirmed. guard_until=' + new Date(until).toISOString(),
          nextCheckAt(time, until));
      }
      // AGY sometimes rolls the previous deadline forward by exactly five
      // hours while the entire new allowance is still available.
      const saved = state?.phase === 'confirmed' ? state.until : state?.anchor;
      const anchor = observed && observed <= time && (!saved || observed > saved) ? observed : saved;
      const windows = Math.round((current.resetAt - anchor) / WINDOW_MS);
      const eligible = full && observed !== current.resetAt;
      const candidate = eligible && Number.isFinite(anchor) && windows >= 1 && time >= anchor &&
        Math.abs(current.resetAt - anchor - windows * WINDOW_MS) <= TOLERANCE_MS;
      const rollover = candidate && fixed && before.canStart && before.sampledAt >= anchor;
      // Three full readings also cover missing history and a shifted deadline.
      const fallback = eligible && fullSamples >= 3;
      const verifying = time < state?.until && (
        (state.phase === 'pending' && ['timeout','unknown','limited'].includes(state.outcome)) ||
        (state.phase === 'sending' && state.outcome === 'sending'));
      const retryAt = state?.retryAt ?? (state?.sentAt + 5 * POLL_MS);
      const retryTimeout = verifying && ((idle && idleSamples >= 3) || fallback) &&
        state.count < 3 && time >= retryAt;
      if (verifying && !retryTimeout) {
        const soon = full || current.status === 'idle-after-reset' || time < retryAt;
        const next = Math.min(state.until, time + (soon && state.count < 3 ? 1 : 5) * POLL_MS,
          current.resetAt > time ? current.resetAt : Infinity);
        return report(state.count >= 3 ? 'Hello pending. Attempt limit reached.' :
          'Hello pending. Eligible samples: ' + (fullSamples || (idle ? idleSamples : 0)), next);
      }
      if (!idle && !rollover && !fallback) {
        const details = current.status === 'active' && current.remaining === 1
          ? ' full reset=' + new Date(current.resetAt).toISOString() : '';
        const confirm = (eligible && !(state?.until > time)) ||
          candidate || current.status === 'possible-idle' || current.status === 'idle-after-reset' ||
          (current.canStart && ['sending','pending','sent'].includes(state?.phase) && state.until > time);
        const deadline = state?.until > time && state.until < current.resetAt ? state.until : current.resetAt;
        const next = ['active','exhausted'].includes(current.status) && !confirm
          ? nextCheckAt(time, deadline) : Math.min(time + POLL_MS, deadline > time ? deadline : Infinity);
        return report('Gemini five-hour quota: ' + current.status + details, next);
      }
      // v0.1.2 could extend a confirmed record indefinitely. Require one
      // extra fresh observation before replacing such a legacy record.
      const staleLegacy = state?.phase === 'confirmed' && !('sentAt' in state) && idleSamples >= 3;
      const live = state && time < state.until && !staleLegacy;
      if (live && !retryTimeout && (state.phase !== 'retry' || time < state.retryAt)) {
        const until = state.phase === 'retry' ? state.retryAt : state.until;
        const legacy = state.phase === 'confirmed' && !('sentAt' in state);
        return report('Hello ' + state.phase + ' until ' + new Date(until).toISOString(),
          legacy ? time + POLL_MS : nextCheckAt(time, until));
      }
      const budget = sendBudget(state, time);
      if (budget.until > time) {
        const deadline = current.resetAt > time ? Math.min(current.resetAt, budget.until) : budget.until;
        return report('Send limit reached. Recheck eligibility at ' + new Date(budget.until).toISOString(),
          nextCheckAt(time, deadline));
      }
      if (!await desktop(signal) || signal.aborted || now() - current.sampledAt > TOLERANCE_MS ||
          now() < time ||
          ((rollover || fallback) && current.resetAt <= now())) {
        previous = undefined;
        return report('Waiting for a fresh desktop and quota check.');
      }
      const count = live ? state.count + 1 : 1;
      const sentAt = now();
      const attempt = { phase: 'sending', outcome:'sending', count, sentAt, until: sentAt + WINDOW_MS + 2 * POLL_MS,
        attempts: [...budget.attempts, sentAt] };
      // Failed attempts near the end of a fixed window must not lock the next one.
      if (fixed && (rollover || fallback)) attempt.until = Math.min(attempt.until, current.resetAt);
      // Keep the last verified boundary across a crash between send and confirmation.
      if (Number.isFinite(anchor)) attempt.anchor = anchor;
      await save(file, attempt);
      report('Sending hello with ' + MODEL + ' attempt=' + count);
      try {
        await send(dataDir, signal);
        attempt.phase = 'sent';
        attempt.outcome = 'sent';
      } catch (error) {
        // Only pre-launch failures guarantee that no request reached Gemini.
        const rejected = ['ENOENT', 'EACCES', 'EPERM', 'EAGAIN', 'ENOEXEC'].includes(error.code);
        const timeout = !signal.aborted && !limited(error.message) &&
          (error.code === 'ETIMEDOUT' || timedOut(error.message));
        attempt.phase = rejected ? (count < 3 ? 'retry' : 'failed') : 'pending';
        attempt.outcome = rejected ? 'failed' : timeout ? 'timeout' : limited(error.message) ? 'limited' : 'unknown';
        if (attempt.phase === 'pending') {
          previous = undefined;
          idleSamples = 0;
          fullSamples = 0;
          attempt.retryAt = now() + count * 3 * POLL_MS;
        }
        if (attempt.phase === 'retry') attempt.retryAt = now() + count * POLL_MS;
        await save(file, attempt);
        if (limited(error.message)) return backoff(null, 'Hello pending.');
        return report('Hello ' + attempt.phase + ': ' + error.message);
      }
      await save(file, attempt);
      return report('Hello sent. Awaiting quota confirmation.');
    } catch (error) {
      previous = undefined;
      if (!signal.aborted && limited(error.message)) return backoff(prior, 'Quota query.');
      if (!signal.aborted) return report('Waiting to check again: ' + error.message);
    }
  };
}

export async function schedule(poll, signal, now = Date.now, sleep = delay, heartbeat) {
  while (!signal.aborted) {
    const started = now();
    const due = (await poll()) ?? started + POLL_MS;
    // Recheck wall time after sleep/resume. Local heartbeats never invoke AGY.
    while (!signal.aborted) {
      const time = now();
      if (time >= due || time < started) break;
      await sleep(Math.min(POLL_MS, due - time), undefined, { signal });
      if (!signal.aborted && now() < due) await heartbeat?.();
    }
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
    const heartbeat = async () => {
      if (snapshot && !signal.aborted) await save(path.join(dataDir, 'status.json'), { ...snapshot, time:Date.now() });
    };
    await schedule(async () => {
      const due = await poll();
      await heartbeat();
      return due;
    }, signal, Date.now, delay, heartbeat);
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
