import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { confirmedIdle, readQuota, createMonitor, desktopOpen, schedule, watch, pluginLoop } from '../quota-plugin/sidecars/watcher/watcher.mjs';

const now = Date.parse('2026-12-16T12:00:00Z');
const minute = 60_000;
const fiveHours = 300 * minute;

async function setup(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'agy-quota-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = path.join(dir, 'hello-attempted');
  const s = { dir, file, time: now, calls: 0, logs: [], open: true, signal: new AbortController().signal };
  s.hooks = {
    desktop: async () => s.open, now: () => s.time, log: msg => s.logs.push(msg),
    quota: async () => readQuota(report(new Date(s.reset ?? s.time + fiveHours).toISOString(), s.remaining ?? 1, s.weekly), s.time),
    send: async () => { s.calls++; if (s.error) throw s.error; },
  };
  s.restart = () => { s.poll = createMonitor(dir, s.signal, s.hooks); };
  s.restart();
  s.step = async (ms = minute) => { s.time += ms; await s.poll(); };
  s.phase = async () => JSON.parse(await readFile(file, 'utf8')).phase;
  return s;
}

test('retries a failed launch after restart, with a persistent three-attempt limit', async t => {
  const s = await setup(t);
  s.error = Object.assign(new Error('missing CLI'), { code: 'ENOENT' });
  await s.poll(); await s.step();
  assert.equal(await s.phase(), 'retry');
  s.restart();
  for (let i = 0; i < 8; i++) await s.step();
  assert.equal(s.calls, 3);
  assert.equal(await s.phase(), 'failed');
  s.error = null;
  await s.step(fiveHours); await s.step();
  assert.equal(s.calls, 4);
  assert.equal(await s.phase(), 'sent');
});

test('ambiguous timeout survives a restart, delayed sample and sleep until the next window', async t => {
  const s = await setup(t);
  s.error = new Error('timeout');
  await s.poll(); await s.step();
  assert.equal(await s.phase(), 'pending');
  s.restart(); s.error = null;
  s.reset = s.time + minute + fiveHours - 35000;
  await s.step(); s.reset = null;
  await s.step(); await s.step();
  assert.equal(s.calls, 1);
  await s.step(fiveHours);
  assert.equal(s.calls, 1);
  await s.step();
  assert.equal(s.calls, 2);
});

test('100% with a fixed countdown confirms the window across restart and rearms at reset', async t => {
  const s = await setup(t);
  await s.poll(); await s.step();
  s.restart();
  s.reset = s.time + fiveHours;
  await s.step(); await s.step();
  assert.equal(await s.phase(), 'confirmed');
  await s.step(fiveHours - 2 * minute);
  assert.equal(s.calls, 1);
  await s.step();
  assert.equal(s.calls, 2);
});

test('100% with no visible consumption or countdown suppresses repeats for five hours plus grace', async t => {
  const s = await setup(t);
  await s.poll(); await s.step();
  s.restart();
  for (let i = 0; i < 301; i++) await s.step();
  assert.equal(s.calls, 1);
  await s.step();
  assert.equal(s.calls, 2);
});

test('successful retry after a launch failure keeps the guard even for a tiny fractional charge', async t => {
  const s = await setup(t);
  s.error = Object.assign(new Error('busy'), { code: 'EAGAIN' });
  await s.poll(); await s.step();
  s.error = null;
  await s.step();
  assert.equal(await s.phase(), 'sent');
  s.remaining = 0.999999;
  s.reset = s.time + fiveHours;
  await s.step();
  assert.equal(await s.phase(), 'confirmed');
  assert.equal(s.calls, 2);
});

test('Dec 17: active at 15:24 cannot renew the 10:22 send guard through 20:22', async t => {
  const s = await setup(t);
  s.time = Date.parse('2026-12-17T10:21:49+08:00');
  await s.poll(); await s.step();
  const reset = s.time + fiveHours;
  s.remaining = 0.999; s.reset = reset;
  await s.step();
  s.reset = reset + fiveHours;
  await s.step(fiveHours - minute - 1000);
  await s.step(121000);
  assert.equal(JSON.parse(await readFile(s.file, 'utf8')).until, reset);
  s.restart();
  s.remaining = 1; s.reset = null;
  await s.step(39 * minute); await s.step();
  assert.equal(s.calls, 2);
});

test('repair stale legacy confirmation after three samples but keep a fresh send protected', async t => {
  const s = await setup(t);
  await writeFile(s.file, JSON.stringify({phase:'confirmed', count:0, until:now+4*60*minute}));
  await s.poll(); await s.step();
  assert.equal(s.calls, 0);
  await s.step();
  assert.equal(s.calls, 1);
  s.remaining = 0.999; s.reset = s.time + fiveHours;
  await s.step();
  s.remaining = 1; s.reset = null;
  s.restart();
  for (let i=0;i<5;i++) await s.step();
  assert.equal(s.calls, 1);
});

test('full quota at the exact five-hour rollover sends once, even across restarts', async t => {
  const s = await setup(t);
  await writeFile(s.file, JSON.stringify({ phase:'confirmed', count:0, until:now, sentAt:now-fiveHours }));
  s.reset = now + fiveHours;
  await s.step(10*minute);
  assert.equal(s.calls, 0);
  await s.step();
  assert.equal(s.calls, 1);
  s.restart();
  await s.step(); await s.step(); await s.step();
  assert.equal(await s.phase(), 'confirmed');
  assert.equal(s.calls, 1);
  s.reset += fiveHours;
  await s.step(fiveHours); await s.step();
  assert.equal(s.calls, 2);
});

test('fixed full quota requires a known rollover and two eligible samples', async t => {
  const s = await setup(t);
  s.reset = now + fiveHours;
  await s.step(10*minute); await s.step();
  await writeFile(s.file, JSON.stringify({ phase:'confirmed', count:0, until:now, sentAt:now-fiveHours }));
  s.reset += 1000;
  await s.step(); await s.step();
  s.reset -= 1000;
  s.weekly = 0; await s.step(); await s.step();
  s.weekly = null; await s.step(); await s.step();
  s.weekly = 0.5; s.remaining = 0.99999; await s.step(); await s.step();
  s.remaining = 1; await s.step();
  assert.equal(s.calls, 0);
  s.error = Object.assign(new Error('busy'), {code:'EAGAIN'});
  await s.step();
  assert.equal(await s.phase(), 'retry');
  s.error = null;
  await s.step();
  assert.equal(await s.phase(), 'sent');
  assert.equal(s.calls, 2);
});

test('real usage confirms a reset and a new idle window needs two fresh observations', async t => {
  const s = await setup(t);
  await s.poll(); await s.step();
  s.remaining = 0.95; s.reset = s.time + fiveHours;
  await s.step();
  assert.equal(await s.phase(), 'confirmed');
  s.remaining = 1;
  await s.step(fiveHours);
  assert.equal(s.calls, 1);
  await s.step();
  assert.equal(s.calls, 2);
});

test('a legacy timestamp and a crash during send both leave a bounded guard', async t => {
  const s = await setup(t);
  for (const marker of [new Date(s.time).toISOString(), JSON.stringify({phase:'sending', count:1, until:s.time+fiveHours})]) {
    await writeFile(s.file, marker);
    s.restart(); await s.poll(); await s.step();
    assert.equal(s.calls, 0);
  }
  await s.step(fiveHours + 3 * minute); await s.step();
  assert.equal(s.calls, 1);
});

test('desktop probe retries a timeout, filters windowless helpers and checks again before send', async t => {
  const s = await setup(t);
  let attempts = 0;
  const open = await desktopOpen(s.signal, async (exe, args) => {
    if (!attempts++) throw new Error('timeout');
    assert.match(args.at(-1), /Win32_Process/);
    assert.match(args.at(-1), /SessionId/);
    return '[]';
  });
  assert.equal(open, false);
  assert.equal(attempts, 2);
  let calls = 0;
  s.hooks.desktop = async () => ++calls < 3;
  s.restart(); await s.poll(); await s.step();
  assert.equal(s.calls, 0);
});

test('tray main process permits polling, remaining sidecars and helpers alone stop it', async t => {
  const s = await setup(t);
  const rows = ['--type=gpu-process', '--type=utility', '--type=renderer',
    '--import=file:///register_loader.js watcher.mjs', 'watcher.mjs'].map((args, i) =>
    ({ ProcessId: process.pid + i + 1, CommandLine: '"Antigravity.exe" ' + args }));
  rows.push({ ProcessId: process.pid, CommandLine: 'Antigravity.exe' }, { CommandLine: null });
  const host = { ProcessId: process.pid + 10, CommandLine: '"Antigravity.exe" --remote-debugging-port=0 --updated' };
  let checks = 0;
  const quota = s.hooks.quota;
  s.hooks.quota = async () => { checks++; return quota(); };
  s.hooks.desktop = signal => desktopOpen(signal, async () => JSON.stringify(rows));
  s.restart();
  rows.push(host);
  await s.poll();
  rows.pop();
  await s.step(); await s.step();
  assert.equal(checks, 1);
  assert.equal(s.calls, 0);
  rows.push(host);
  await s.step();
  assert.equal(s.calls, 0);
  await s.step();
  assert.equal(s.calls, 1);
});

test('poll timing includes command duration and heartbeat records last successful sample', async t => {
  const s = await setup(t);
  const c = new AbortController();
  const waits = [];
  await schedule(async () => { s.time += 12345; }, c.signal, () => s.time, async ms => {
    waits.push(ms); c.abort();
  });
  assert.deepEqual(waits, [minute - 12345]);
  s.remaining = 0.6;
  await s.poll();
  for (let i=0;i<5;i++) await s.step();
  assert.equal(s.logs.length, 2);
  assert.ok(s.logs.at(-1).endsWith('last_success=' + new Date(s.time).toISOString()));
});

test('closing the status reader leaves the worker snapshot intact', {timeout:10000}, async t => {
  const s = await setup(t);
  const data = path.join(s.dir,'.gemini','antigravity','sidecar_data','agy-quota-timer','watcher','data');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(data,{recursive:true});
  const file = path.join(data,'status.json');
  const snapshot = JSON.stringify({pid:process.pid, mode:'background', time:Date.now(), sample:{remaining:0.875}});
  await writeFile(file,snapshot);
  const script = fileURLToPath(new URL('../quota-plugin/sidecars/watcher/background.mjs',import.meta.url));
  const child = spawn(process.execPath,[script,'--panel'],{
    env:{...process.env,HOME:s.dir,USERPROFILE:s.dir}, windowsHide:true
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const closed = once(child,'close');
  const [line] = await once(child.stdout,'data');
  assert.match(Buffer.from(line.toString(),'base64').toString(),/87\.5000%/);
  child.stdin.end();
  assert.equal((await closed)[0],0);
  assert.equal(await readFile(file,'utf8'),snapshot);
});

test('standalone mode samples without a desktop and publishes a heartbeat', async t => {
  const s = await setup(t);
  s.open = false;
  s.remaining = 0.7;
  const c = new AbortController();
  const running = watch(s.dir, c.signal, { ...s.hooks, mode:'background' })
    .catch(e => { if (!c.signal.aborted) throw e; });
  try {
    let snapshot;
    for (let i=0; i<100 && !snapshot; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      snapshot = await readFile(path.join(s.dir,'status.json'),'utf8').catch(() => null);
    }
    const info = JSON.parse(snapshot);
    assert.equal(info.mode, 'background');
    assert.equal(info.pid, process.pid);
    assert.equal(info.sample.remaining, 0.7);
    assert.equal(info.lastSuccess, new Date(s.time).toISOString());
    assert.equal(s.calls, 0);
  } finally { c.abort(); await running; }
});

test('a running plugin yields the lock to background and retains the send guard', async t => {
  const s = await setup(t);
  await s.poll(); await s.step();
  assert.equal(s.calls, 1);
  const a = new AbortController(), b = new AbortController();
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const plugin = pluginLoop(s.dir, a.signal, {...s.hooks, log:ready})
    .catch(e => { if (!a.signal.aborted) throw e; });
  try {
    await Promise.race([started,plugin]);
    await writeFile(path.join(s.dir,'background.enabled'),'test');
    let acquired = false;
    for (let i=0;i<50 && !acquired;i++) {
      try {
        await watch(s.dir,b.signal,{...s.hooks, mode:'background', log:() => { acquired=true; b.abort(); }});
      } catch (e) {
        if (e.code !== 'EADDRINUSE') throw e;
        await new Promise(resolve => setTimeout(resolve,100));
      }
    }
    assert.ok(acquired);
    s.restart(); await s.step(); await s.step();
    assert.equal(s.calls,1);
  } finally { a.abort(); b.abort(); await plugin; }
});

test('only one watcher can poll the same data directory', async t => {
  const s = await setup(t);
  const a = new AbortController(), b = new AbortController();
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  s.hooks.log = started;
  const first = watch(s.dir, a.signal, s.hooks).catch(e => { if (!a.signal.aborted) throw e; });
  await Promise.race([ready, first]);
  try {
    s.hooks.desktop = async () => { b.abort(); return false; };
    await assert.rejects(watch(s.dir, b.signal, s.hooks), { code: 'EADDRINUSE' });
  } finally { a.abort(); await first; }
});

function report(resetAt, remaining = 1, weeklyRemaining = 0.9) {
  return {
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: [
      { name: 'Claude and GPT models', buckets: [{ id: '3p-5h', window: '5h', remaining_fraction: 0 }] },
      { name: 'Gemini Models', buckets: [
        { id: 'gemini-weekly', window: 'weekly', remaining_fraction: weeklyRemaining },
        { id: 'gemini-5h', window: '5h', remaining_fraction: remaining, reset_time: resetAt },
      ] },
    ] } },
  };
}

test('requires a moving five-hour reset time across two consecutive samples', () => {
  const first = readQuota(report(new Date(now + fiveHours).toISOString()), now);
  const fixed = readQuota(report(new Date(now + fiveHours).toISOString()), now + minute);
  const moving = readQuota(report(new Date(now + fiveHours + minute).toISOString()), now + minute);
  assert.equal(first.status, 'possible-idle');
  assert.equal(fixed.status, 'active');
  assert.equal(confirmedIdle(undefined, first), false);
  assert.equal(confirmedIdle(first, fixed), false);
  assert.equal(confirmedIdle(first, moving), true);
});

test('confirms full quota with a past reset time, including the unused-window epoch', () => {
  for (const resetAt of ['1970-01-01T00:00:00Z', new Date(now - minute).toISOString()]) {
    const first = readQuota(report(resetAt), now);
    const next = readQuota(report(resetAt), now + minute);
    assert.equal(first.status, 'idle-after-reset');
    assert.equal(confirmedIdle(first, next), true);
    assert.equal(readQuota(report(resetAt, 0.99), now).status, 'unknown');
  }
});

test('skips unknown and exhausted Gemini quota', () => {
  assert.equal(readQuota(report(undefined), now).status, 'unknown');
  assert.equal(readQuota(report(new Date(now + fiveHours).toISOString(), 1, 0), now).status, 'exhausted');
  assert.equal(readQuota(report(new Date(now + minute).toISOString(), 0), now).status, 'exhausted');
  assert.equal(readQuota(report(new Date(now + fiveHours).toISOString(), 0.99), now).status, 'active');
  assert.throws(() => readQuota({ status: 'ERROR' }, now), /did not return a quota report/u);
});
