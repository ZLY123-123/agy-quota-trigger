import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { data, marker, status } from '../quota-plugin/sidecars/watcher/background.mjs';
import { cp, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const plugin = 'agy-quota-timer';
const sidecar = `${plugin}/watcher`;
const configDir = path.join(os.homedir(), '.gemini', 'config');
const configFile = path.join(configDir, 'config.json');
const target = path.join(configDir, 'plugins', plugin);
const source = fileURLToPath(new URL('../quota-plugin/', import.meta.url));
const worker = path.join(target, 'sidecars', 'watcher', 'background.mjs');
function startup(action) {
  execFileSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-File', fileURLToPath(new URL('./startup.ps1', import.meta.url)),
      action, process.execPath, worker], { stdio:'inherit' });
}

function readConfig() {
  return readFile(configFile, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '{}';
    throw error;
  });
}

async function saveConfig(original, config) {
  const tempFile = `${configFile}.${randomUUID()}.tmp`;
  await writeFile(tempFile, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx' });
  try {
    if (await readConfig() !== original) throw new Error('Antigravity changed its configuration. Run this command again.');
    await rename(tempFile, configFile);
  } finally {
    await unlink(tempFile).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function main() {
  const [command, extra] = process.argv.slice(2);
  if (extra || !['enable', 'disable', 'background', 'status'].includes(command)) {
    throw new Error('Usage: node scripts/quota-timer.mjs background|enable|disable|status');
  }
  if (process.platform !== 'win32') throw new Error('This sidecar requires Windows');
  if (command === 'status') {
    console.log(status());
    startup('status');
    return;
  }
  const enabled = command === 'enable';
  const background = command === 'background';
  const pause = path.join(data, 'plugin.paused');
  await mkdir(data, { recursive:true });
  if (!enabled) await writeFile(pause, 'paused');
  if (enabled || background) {
    await mkdir(path.dirname(target), { recursive: true });
    await cp(source, target, { recursive: true });
  }
  if (existsSync(marker)) {
    await unlink(marker);
    await delay(1800);
    startup('remove');
  }
  if (background) {
    startup('install');
  }
  const original = await readConfig();
  const config = JSON.parse(original.replace(/^\uFEFF/u, ''));
  const wasEnabled = config.sidecars?.[sidecar]?.enabled;
  if (enabled) {
    config.plugins ??= {};
    config.plugins[plugin] = { ...config.plugins[plugin], enabled: true };
  } else if (!background && !config.sidecars?.[sidecar]) {
    console.log('Quota timer is already disabled.');
    return;
  }
  config.sidecars ??= {};
  config.sidecars[sidecar] = { ...config.sidecars[sidecar], enabled };
  if (!background || wasEnabled) {
    await saveConfig(original, config);
  }
  if (enabled && existsSync(pause)) await unlink(pause);
  if (background) {
    await writeFile(marker, randomUUID());
    startup('start');
    console.log('Background enabled. Check with: node scripts/quota-timer.mjs status');
    return;
  }
  console.log(`Quota timer ${enabled ? 'enabled' : 'disabled'} in ${configFile}`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
