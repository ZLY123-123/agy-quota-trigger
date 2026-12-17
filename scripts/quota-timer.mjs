import { randomUUID } from 'node:crypto';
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
  if (extra || !['enable', 'disable'].includes(command)) {
    throw new Error('Usage: node scripts/quota-timer.mjs enable|disable');
  }
  if (process.platform !== 'win32') throw new Error('This sidecar requires Windows');
  const original = await readConfig();
  const config = JSON.parse(original.replace(/^\uFEFF/u, ''));
  const enabled = command === 'enable';
  if (enabled) {
    await mkdir(path.dirname(target), { recursive: true });
    await cp(source, target, { recursive: true });
    config.plugins ??= {};
    config.plugins[plugin] = { ...config.plugins[plugin], enabled: true };
  } else if (!config.sidecars?.[sidecar]) {
    console.log('Quota timer is already disabled.');
    return;
  }
  config.sidecars ??= {};
  config.sidecars[sidecar] = { ...config.sidecars[sidecar], enabled };
  await saveConfig(original, config);
  console.log(`Quota timer ${enabled ? 'enabled' : 'disabled'} in ${configFile}`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
