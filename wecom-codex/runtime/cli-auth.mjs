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
  let key, data, modified;
  try {
    key = await readFile(keyFile, 'utf8');
    data = await readFile(credentialFile);
    modified = (await stat(credentialFile)).mtimeMs;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw new Error('办公授权缓存无法读取，请检查插件私有数据目录。', { cause: error });
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key.trim(), 'base64'), data.subarray(0, 12));
    decipher.setAuthTag(data.subarray(-16));
    const value = JSON.parse(Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]).toString());
    if (typeof value.token !== 'string' || !value.token || typeof value.bot?.id !== 'string' || typeof value.bot.secret !== 'string') throw new Error('Invalid credential fields');
    return { value, modified };
  } catch (cause) {
    throw Object.assign(new Error('办公授权缓存损坏，请使用检查授权重新连接。', { cause }), { invalidCredentials: true });
  }
}

export async function officeAuthorized() {
  const config = await readJson(configFile, {});
  let saved;
  try { saved = await savedCredentials(); }
  catch (error) { if (error.invalidCredentials) return false; throw error; }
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
  if (!force) {
    let saved;
    try { saved = await savedCredentials(); }
    catch (error) { if (error.invalidCredentials) return { state: 'check_failed' }; throw error; }
    if (saved?.value.bot.id === config.botId && saved.value.bot.secret === config.secret
      && Date.now() - saved.modified < cliRenewInterval) return { state: 'ready' };
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!await acquireLock()) return { state: 'renewing' };
  try {
    let invalidCredentials = false;
    try { await savedCredentials(); }
    catch (error) { if (!error.invalidCredentials) throw error; invalidCredentials = true; }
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
    const readOriginal = path => readFile(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
    const [originalKey, originalCredentials] = await Promise.all([readOriginal(keyFile), readOriginal(credentialFile)]);
    let key = originalKey && Buffer.from(originalKey.toString().trim(), 'base64');
    const replaceKey = !key || key.length !== 32;
    if (replaceKey) key = randomBytes(32);
    // Only a successful refresh may replace an unreadable cache. Keep its exact
    // bytes for recovery, including a malformed key; failed refreshes touch neither.
    if (invalidCredentials || (originalCredentials && !originalKey) || (replaceKey && originalKey)) {
      const suffix = '.invalid-' + randomUUID();
      if (originalKey) await writeFile(keyFile + suffix, originalKey, { mode: 0o600, flag: 'wx' });
      if (originalCredentials) await writeFile(credentialFile + suffix, originalCredentials, { mode: 0o600, flag: 'wx' });
    }
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const value = { bot: { id: config.botId, secret: config.secret, create_time: time }, token: data.token };
    const encrypted = Buffer.concat([iv, cipher.update(JSON.stringify(value)), cipher.final(), cipher.getAuthTag()]);
    const temporary = credentialFile + '.' + randomUUID();
    const temporaryKey = keyFile + '.' + randomUUID();
    let keyReplaced = false;
    try {
      await writeFile(temporary, encrypted, { mode: 0o600, flag: 'wx' });
      if (replaceKey) {
        await writeFile(temporaryKey, key.toString('base64'), { mode: 0o600, flag: 'wx' });
        await rename(temporaryKey, keyFile);
        keyReplaced = true;
      }
      await rename(temporary, credentialFile);
    } catch (error) {
      if (keyReplaced) {
        if (originalKey) {
          await writeFile(temporaryKey, originalKey, { mode: 0o600, flag: 'wx' });
          await rename(temporaryKey, keyFile);
        } else await rm(keyFile, { force: true });
      }
      throw error;
    } finally {
      await rm(temporary, { force: true });
      await rm(temporaryKey, { force: true });
    }
    return { state: 'ready' };
  } catch {
    return { state: 'check_failed' };
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
