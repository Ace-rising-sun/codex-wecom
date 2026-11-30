import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { configFile, directory, readJson } from './local.mjs';

export const cliAccount = join(directory, 'cli-account');
const keyFile = join(cliAccount, '.encryption_key');
const credentialFile = join(cliAccount, 'credentials.enc');
const lock = join(directory, 'cli-auth.lock');
export const cliRenewInterval = 24 * 60 * 60_000;

export function officeEnvironment(env) {
  return { ...env, WECOM_CLI_CONFIG_DIR: cliAccount, WECOM_CLI_ACCESS_TOKEN: '' };
}

async function savedCredentials() {
  try {
    const key = Buffer.from((await readFile(keyFile, 'utf8')).trim(), 'base64');
    const data = await readFile(credentialFile);
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(-16));
    const value = JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString());
    return { value, modified: (await stat(credentialFile)).mtimeMs };
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new Error('办公授权缓存无法读取，请检查插件私有数据目录。', { cause: error });
  }
}

export async function officeAuthorized() {
  const config = await readJson(configFile, {});
  const saved = await savedCredentials();
  return Boolean(config.secret && saved?.value.token && saved.value.bot?.id === config.botId
    && saved.value.bot.secret === config.secret);
}

async function acquireLock() {
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const owner = await readJson(join(lock, 'owner.json'), null);
    if (owner) {
      try { process.kill(owner.pid, 0); return false; } catch (probe) {
        if (probe.code !== 'ESRCH') return false;
      }
    } else if (Date.now() - (await stat(lock)).mtimeMs < 60_000) return false;
    await rm(lock, { recursive: true, force: true });
    try { await mkdir(lock, { mode: 0o700 }); } catch (retry) {
      if (retry.code === 'EEXIST') return false;
      throw retry;
    }
  }
  await writeFile(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
  return true;
}

export async function ensureOfficeAuthorization({ force = false } = {}) {
  const config = await readJson(configFile, {});
  if (!config.botId || !config.secret) return { state: 'unconfigured' };
  const saved = await savedCredentials();
  if (!force && await officeAuthorized() && Date.now() - saved.modified < cliRenewInterval) return { state: 'ready' };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!await acquireLock()) return { state: 'renewing' };
  try {
    if (saved && (saved.value.bot?.id !== config.botId || saved.value.bot.secret !== config.secret)) {
      await rm(credentialFile, { force: true });
    }
    const time = Math.floor(Date.now() / 1000);
    const nonce = 'cli_' + time + '_' + randomBytes(8).toString('hex');
    const signature = createHash('sha256').update(config.secret + config.botId + time + nonce).digest('hex');
    const response = await fetch('https://qyapi.weixin.qq.com/cgi-bin/aibot/cli/get_cli_config', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
      headers: { 'Content-Type': 'application/json', 'X-WeCom-Cli-Info': JSON.stringify({
        version: '1.3.4', platform: process.platform + '/' + process.arch, distribution: 'wecom',
      }) },
      body: JSON.stringify({ bot_id: config.botId, time, nonce, signature, bind_source: 1 }),
    });
    const data = await response.json();
    if (!response.ok || data.errcode || typeof data.token !== 'string' || !data.token) {
      const state = [853004, 853005].includes(data.errcode) ? 'credentials_rejected'
        : [853006, 853007, 850001].includes(data.errcode) ? 'permission_required' : 'check_failed';
      return { state };
    }
    // A save in another process must not bind an old robot after the form changed.
    const latest = await readJson(configFile, {});
    if (latest.botId !== config.botId || latest.secret !== config.secret) return { state: 'renewing' };
    await mkdir(cliAccount, { recursive: true, mode: 0o700 });
    let key;
    try {
      key = Buffer.from((await readFile(keyFile, 'utf8')).trim(), 'base64');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      key = randomBytes(32);
      await writeFile(keyFile, key.toString('base64'), { mode: 0o600, flag: 'wx' });
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const value = { bot: { id: config.botId, secret: config.secret, create_time: time }, token: data.token };
    const encrypted = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]);
    const temporary = credentialFile + '.' + randomUUID();
    try {
      await writeFile(temporary, encrypted, { mode: 0o600, flag: 'wx' });
      await rename(temporary, credentialFile);
    } finally {
      await rm(temporary, { force: true });
    }
    return { state: 'ready' };
  } catch {
    return { state: 'check_failed' };
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
