import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { confirmedIdle, readQuota, createMonitor, desktopOpen, schedule, watch, pluginLoop, nextCheckAt, sendHello, sendBudget } from '../quota-plugin/sidecars/watcher/watcher.mjs';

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

test('rollover tolerates clock drift and a 61-second CLI query', async t => {
  for (const drift of [-30000,1000,30000]) {
    const s = await setup(t);
    await writeFile(s.file, JSON.stringify({phase:'confirmed',count:0,until:now,sentAt:now-fiveHours}));
    s.reset = now + fiveHours + drift;
    const read = s.hooks.quota;
    s.hooks.quota = async () => { s.time += 61000; return read(); };
    s.restart();
    s.time = await s.poll();
    assert.equal(s.calls,0);
    await s.poll();
    assert.equal(s.calls,1);
  }
});

test('moving reset accepts slow CLI work but excludes a sleep gap', async t => {
  const s = await setup(t);
  const read = s.hooks.quota;
  s.hooks.quota = async () => { s.time += 61000; return read(); };
  s.restart();
  await s.poll();
  await s.step(6*minute);
  assert.equal(s.calls,0);
  await s.step();
  assert.equal(s.calls,1);
});

test('no prior boundary: three full samples trigger and an interrupted send can recover', async t => {
  const s = await setup(t);
  s.reset = now + 40*minute;
  s.time = await s.poll(); s.time = await s.poll();
  assert.equal(s.calls,0);
  await s.poll();
  assert.equal(s.calls,1);
  const record=JSON.parse(await readFile(s.file,'utf8'));
  await writeFile(s.file,JSON.stringify({...record,phase:'sending',outcome:'sending'}));
  s.restart();
  for(let i=0;i<4;i++) await s.step();
  assert.equal(s.calls,1);
  await s.step();
  assert.equal(s.calls,2);
});

test('slow queries whose quota timestamp predates the response still trigger', async t => {
  const s = await setup(t);
  const read = s.hooks.quota;
  s.hooks.quota = async () => { s.reset=s.time+fiveHours; s.time+=61000; return read(); };
  s.restart();
  for(let i=0;i<3;i++) s.time=await s.poll();
  assert.equal(s.calls,1);
});

test('failed attempt protection ends at a known rollover', async t => {
  const s=await setup(t);
  s.error=new Error('timeout');
  s.reset=now+3*minute;
  await s.poll(); await s.step(); await s.step();
  assert.equal(s.calls,1);
  s.error=null;
  s.reset+=fiveHours;
  await s.step(); await s.step(); await s.step();
  assert.equal(s.calls,2);
});

test('rolling limits release slots exactly at the boundary, using the later of both deadlines',()=>{
  const hour=60*minute, day=24*hour;
  const attempts=[...Array.from({length:15},(_,i)=>now-day+(50+i*65)*minute),
    now-20*minute,now-10*minute,now-1];
  const budget=sendBudget({attempts},now);
  assert.equal(budget.hour,3);
  assert.equal(budget.day,18);
  assert.equal(budget.until,now+50*minute);
  assert.equal(sendBudget({attempts},budget.until-1).until,budget.until);
  assert.equal(sendBudget({attempts},budget.until).until,0);
  assert.equal(sendBudget({attempts},now+40*minute).hour,2);
});

test('abnormal five-minute resets stay within both rolling limits for 48 hours across restarts',async t=>{
  const s=await setup(t);
  const sends=[], checks=[];
  const read=s.hooks.quota;
  s.hooks.quota=async()=>{
    checks.push(s.time);
    s.reset=now+5*minute*(1+Math.floor((s.time-now)/(5*minute)));
    return read();
  };
  s.hooks.send=async()=>{sends.push(s.time);};
  s.restart();
  while(s.time<now+48*60*minute){
    const n=sends.length;
    const due=await s.poll();
    assert.ok(due>s.time);
    s.time=due;
    if(n!==sends.length) s.restart();
  }
  for(const [i,at] of sends.entries()){
    if(i>=3) assert.ok(at-sends[i-3]>=60*minute);
    if(i>=18) assert.ok(at-sends[i-18]>=1440*minute);
  }
  assert.equal(sends.filter(at=>at<now+1440*minute).length,18);
  assert.equal(sends.length,36);
  assert.ok(checks.some(at=>at>now+12*60*minute && at<now+13*60*minute));
  assert.ok(s.logs.some(line=>line.includes('Send limit reached')));
  t.diagnostic('Abnormal resets: '+sends.length+' attempts over 48 hours');
});

test('a timed-out send reserves a slot before launch and blocks retries until the hour rolls', async t=>{
  const s=await setup(t);
  const first=now-20*minute;
  await writeFile(s.file,JSON.stringify({phase:'failed',count:3,until:now-1,attempts:[first,now-10*minute]}));
  let reserved;
  s.hooks.send=async()=>{
    s.calls++;
    reserved=JSON.parse(await readFile(s.file,'utf8'));
    throw new Error('timeout');
  };
  s.restart();
  await s.poll();await s.step();
  assert.equal(reserved.phase,'sending');
  assert.equal(reserved.attempts.length,3);
  s.restart();
  for(let i=0;i<38;i++)await s.step();
  assert.equal(s.calls,1);
  await s.step();
  assert.equal(s.calls,2);
  assert.equal(reserved.sentAt,first+60*minute);
});

test('upgrade combines plugin and background timestamps with the legacy marker once',async t=>{
  const s=await setup(t);
  const dir=path.join(s.dir,'data'), logs=path.join(s.dir,'logs');
  await mkdir(dir); await mkdir(logs);
  const line=at=>new Date(at).toISOString()+' Sending hello with test attempt=1\n';
  await writeFile(path.join(logs,'sidecar.log'),line(now-1500*minute)+line(now-30*minute));
  await writeFile(path.join(logs,'background.log'),line(now-20*minute)+line(now-10*minute+500));
  const file=path.join(dir,'hello-attempted');
  await writeFile(file,JSON.stringify({sentAt:now-10*minute,phase:'confirmed',count:0,until:now-1}));
  const poll=createMonitor(dir,s.signal,s.hooks);
  await poll(); s.time+=minute; await poll();
  assert.equal(s.calls,0);
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')).attempts,[now-30*minute,now-20*minute,now-10*minute]);
});

test('unwritable reservation or corrupt history stops sending while quota checks continue',async t=>{
  const s=await setup(t);
  const temp=s.file+'.'+process.pid+'.tmp';
  await mkdir(temp);
  await s.poll(); await s.step();
  assert.equal(s.calls,0);
  await rm(temp,{recursive:true});
  await writeFile(s.file,JSON.stringify({phase:'confirmed',count:0,until:now-1,attempts:null}));
  await s.step(); await s.step();
  assert.equal(s.calls,0);
  assert.match(s.logs.at(-1),/Invalid send history/);
});

test('adaptive polling stops at cadence boundaries and at the exact reset', () => {
  for (const [left, wait] of [[300,30],[61,1],[60,10],[11,1],[10,2],[2,2],[0.25,0.25]]) {
    assert.equal(nextCheckAt(now,now+left*minute),now+wait*minute);
  }
});

test('24 hours of fixed windows: one trigger each, local heartbeats between checks', async t => {
  const s = await setup(t);
  const seen = [], sends = [];
  const controller = new AbortController();
  let beats = 0;
  s.hooks.quota = async () => {
    seen.push(s.time);
    const start = now + Math.floor((s.time-now)/fiveHours)*fiveHours;
    const used = sends.at(-1) >= start;
    return readQuota(report(new Date(start+fiveHours).toISOString(),used ? 0.9999 : 1), s.time);
  };
  s.hooks.send = async () => sends.push(s.time);
  await writeFile(s.file,JSON.stringify({phase:'confirmed',count:0,until:now,sentAt:now-fiveHours}));
  s.restart();
  await schedule(s.poll,controller.signal,()=>s.time,async ms=>{
    s.time += ms;
    if(s.time>=now+1440*minute) controller.abort();
  },()=>{ beats++; });
  for(let i=0;i<5;i++) assert.ok(seen.includes(now+i*fiveHours));
  assert.deepEqual(sends,Array.from({length:5},(_,i)=>now+i*fiveHours+minute));
  assert.ok(seen.length<=120);
  assert.ok(beats>1200);
  t.diagnostic('Queries per simulated day: '+seen.length);
});

test('overnight power loss skips previous windows and checks the current one twice',async t=>{
  const s=await setup(t);
  s.remaining=0.8; s.reset=now+minute;
  assert.equal(await s.poll(),s.reset);
  s.time+=12*60*minute;
  s.reset+=3*fiveHours; s.remaining=1;
  s.restart();
  assert.equal(await s.poll(),s.time+minute);
  assert.equal(s.calls,0);
  await s.step();
  assert.equal(s.calls,1);
  const record=JSON.parse(await readFile(s.file,'utf8'));
  await writeFile(s.file,JSON.stringify({...record,phase:'sending'}));
  s.restart(); await s.step(); await s.step(); await s.step();
  assert.equal(s.calls,1);
});

test('resume after a long sleep skips missed checks instead of replaying them',async()=>{
  let time=now;
  const calls=[], c=new AbortController();
  await schedule(async()=>{
    calls.push(time);
    if(calls.length===2)c.abort();
    return time+30*minute;
  },c.signal,()=>time,async()=>{time+=12*60*minute;});
  assert.deepEqual(calls,[now,now+12*60*minute]);
});

test('rate limit cooldown survives restarts, grows, caps and resets after success',async t=>{
  const s=await setup(t);
  let calls=0;
  const quota=s.hooks.quota;
  s.hooks.quota=async()=>{calls++;throw new Error('HTTP 429 Too Many Requests');};
  for(const minutes of [5,10,20,30,30]){
    s.restart();
    const due=await s.poll();
    assert.equal(due,s.time+minutes*minute);
    s.restart(); s.time=due-1;
    assert.equal(await s.poll(),due);
    s.time=due;
  }
  assert.equal(calls,5);
  const fail=s.hooks.quota;
  s.hooks.quota=quota; s.restart(); await s.poll();
  s.hooks.quota=fail; s.restart();
  assert.equal(await s.poll(),s.time+5*minute);
  assert.equal(s.calls,0);
});

test('a rate-limited send keeps the ambiguity guard after cooldown and restart', async t => {
  const s = await setup(t);
  s.error = new Error('Too many requests');
  s.time = await s.poll();
  const due = await s.poll();
  assert.equal(due, s.time + 5 * minute);
  assert.equal(await s.phase(), 'pending');
  s.restart();
  s.time = due;
  s.error = null;
  s.time = await s.poll();
  const protectedNext = await s.poll();
  assert.equal(s.calls, 1);
  assert.equal(protectedNext, s.time + minute);
  s.time = protectedNext;
  await s.poll();
  assert.equal(s.calls,2);
});

test('a slow second desktop check crossing reset discards the previous window', async t => {
  const s = await setup(t);
  s.reset = now + 65_000;
  await writeFile(s.file,JSON.stringify({phase:'confirmed',count:0,until:s.reset-fiveHours,sentAt:s.reset-2*fiveHours}));
  let probes = 0;
  s.hooks.desktop = async () => { if (++probes === 3) s.time += 6000; return true; };
  s.restart();
  s.time = await s.poll();
  await s.poll();
  assert.equal(s.calls,0);
  s.reset += fiveHours;
  await s.step(); await s.step();
  assert.equal(s.calls,1);
});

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

test('CLI has 180 seconds and timeout, rate limit and successful responses remain distinct',async()=>{
  const invoke = output => sendHello('.',new AbortController().signal,async(args,dir,signal,timeout)=>{
    assert.equal(args[args.indexOf('--print-timeout')+1],'180s');
    assert.equal(timeout,195000);
    return output;
  });
  await assert.rejects(invoke('{"status":"ERROR","message":"DEADLINE_EXCEEDED"}'), /timeout/);
  await assert.rejects(invoke('429 timeout'), /rate limited/);
  await invoke('{"status":"SUCCESS","text":"timeout"}');
});

test('timeout on a rolled window: three fresh fixed full readings allow replay', async t => {
  const s = await setup(t);
  await writeFile(s.file,JSON.stringify({phase:'confirmed',count:0,until:now,sentAt:now-fiveHours}));
  s.reset = now + fiveHours;
  s.error = Object.assign(new Error('agy.exe -p: SIGTERM'),{code:'ETIMEDOUT'});
  await s.step(5*minute); await s.step();
  assert.equal(s.calls,1);
  s.error = null;
  await s.step(); await s.step();
  assert.equal(await s.phase(),'pending');
  assert.equal(s.calls,1);
  await s.step();
  assert.equal(s.calls,2);
  assert.equal(await s.phase(),'sent');
  s.remaining = 0.999999;
  s.reset = s.time + fiveHours;
  await s.step();
  const record = JSON.parse(await readFile(s.file,'utf8'));
  assert.equal(record.phase,'confirmed');
  assert.equal(record.outcome,'sent');
  assert.equal(record.count,2);
});

test('delayed consumption after timeout stops retries but does not claim CLI success',async t=>{
  const s=await setup(t);
  s.error=new Error('deadline exceeded');
  await s.poll(); await s.step();
  await s.step(); await s.step();
  s.remaining=0.99999; s.reset=s.time+fiveHours-minute;
  await s.step();
  const record=JSON.parse(await readFile(s.file,'utf8'));
  assert.equal(record.outcome,'timeout');
  assert.equal(record.evidence,'usage');
  s.restart(); s.remaining=1; s.reset=null;
  for(let i=0;i<6;i++) await s.step();
  assert.equal(s.calls,1);
});

test('timeouts never reuse pre-send samples or exceed three attempts across restarts',async t=>{
  const s=await setup(t);
  s.error=new Error('timed out');
  await s.poll(); await s.step();
  await s.step(); await s.step();
  assert.equal(s.calls,1);
  s.restart();
  await s.step(); await s.step();
  assert.equal(s.calls,1);
  await s.step();
  assert.equal(s.calls,2);
  for(let i=0;i<5;i++) await s.step();
  assert.equal(s.calls,2);
  await s.step();
  s.restart();
  for(let i=0;i<20;i++) await s.step();
  assert.equal(s.calls,3);
  assert.equal(await s.phase(),'pending');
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

test('fixed full quota requires eligible samples and respects a consumed window', async t => {
  const s = await setup(t);
  s.reset = now + fiveHours;
  await s.step(10*minute); await s.step();
  await writeFile(s.file, JSON.stringify({ phase:'confirmed', count:0, until:now, sentAt:now-fiveHours }));
  s.reset += 31000;
  await s.step(); await s.step();
  s.reset -= 31000;
  s.weekly = 0; await s.step(); await s.step();
  s.weekly = null; await s.step(); await s.step();
  s.weekly = 0.5; s.remaining = 0.99999; await s.step(); await s.step();
  s.remaining = 1; await s.step(); await s.step(); await s.step();
  s.reset += fiveHours;
  await s.step(fiveHours);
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
