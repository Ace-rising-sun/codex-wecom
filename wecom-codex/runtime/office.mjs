import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { directory, configFile, readJson, saveJson } from './local.mjs';
import { cliExecutable, checkCliAuthorization } from './cli.mjs';
import { officeEnvironment } from './cli-auth.mjs';

const execute = promisify(execFile);
const file = join(directory, 'office-permissions.json');
const day = 86_400_000;
const keyword = ['wecom-codex-permission-check'];
const queries = [
  ['消息会话', ['message', 'aibot', 'sessions', 'list'], 'sessions'],
  ['待办查询', ['todo', 'list', '--json', JSON.stringify({ keywords: keyword, limit: 1 })], 'items'],
  ['文档搜索', ['doc', 'search', '--json', JSON.stringify({ keywords: keyword, limit: 1 })], 'docs'],
  ['通讯录搜索', ['contact', 'users', 'search', '--json', JSON.stringify({ keywords: keyword })], 'users'],
];

function parse(value) {
  try { return JSON.parse(value); } catch { return null; }
}

export function permissionResult(data, field, success) {
  if (data?.errcode === 850003) return 'expired';
  if (data?.errcode === 850002) return 'denied';
  // Successful empty searches can omit the result array and return just a count.
  if (success && data && (data.errcode === 0 || (data.errcode == null
    && (Array.isArray(data[field]) || data[field + '_count'] === 0)))) return 'available';
  return 'unknown';
}

async function probe(args, field) {
  try {
    const result = await execute(cliExecutable(), args, {
      env: officeEnvironment(process.env), timeout: 12_000, windowsHide: true, maxBuffer: 512_000,
    });
    return permissionResult(parse(result.stdout), field, true);
  } catch (error) {
    return permissionResult(parse(error.stdout) ?? parse(error.stderr), field, false);
  }
}

async function readOffice() {
  const { botId } = await readJson(configFile, {});
  const scope = createHash('sha256').update(botId ?? '').digest('hex');
  const saved = await readJson(file, null);
  return saved?.scope === scope ? saved : { scope, automatic: true, reminders: false, checkedAt: 0, results: {}, notified: [] };
}

export async function officeStatus() {
  const state = await readOffice();
  return { automatic: state.automatic, reminders: state.reminders, checkedAt: state.checkedAt,
    items: queries.map(([label,, key]) => ({ label, state: state.results[key] ?? 'unknown' })) };
}

// Only the running bridge writes status, including checks requested by other settings processes.
export function officeMonitor({ canNotify, notify, check = checkCliAuthorization, query = probe }) {
  let queue = Promise.resolve();
  function serialize(action) {
    const result = queue.then(action);
    queue = result.catch(() => {});
    return result;
  }
  async function remind(state) {
    if (!state.reminders || !canNotify() || Date.now() - state.checkedAt >= day) return;
    const pending = queries.filter(([,, key]) => state.results[key] === 'expired' && !state.notified.includes(key));
    if (!pending.length) return;
    // A crash or missing acknowledgement must not duplicate a private reminder.
    state.notified.push(...pending.map(([,, key]) => key));
    await saveJson(file, state);
    try {
      await notify('企微办公权限已过期：' + pending.map(([label]) => label).join('、')
        + '。请在企微机器人「可使用权限」中手动续期，再到插件的「办公授权」点「检查业务权限」。');
    } catch {
      console.error('办公权限提醒未确认，未自动重发');
    }
  }
  return {
    configure: input => serialize(async () => {
      if (typeof input.automatic !== 'boolean' || typeof input.reminders !== 'boolean') throw Error('办公授权选项无效。');
      const state = await readOffice();
      state.automatic = input.automatic;
      state.reminders = input.reminders;
      await saveJson(file, state);
      return officeStatus();
    }),
    check: (manual = false) => serialize(async () => {
      const state = await readOffice();
      const health = await check();
      if (health.state !== 'available') {
        if (manual) throw Error('请先检查 CLI 身份连接，业务权限未检查。');
        return;
      }
      if (manual || (state.automatic && Date.now() - state.checkedAt >= day)) {
        const results = await Promise.all(queries.map(async ([, args, key]) => [key, await query(args, key)]));
        if (state.scope !== (await readOffice()).scope) throw Error('机器人已切换，请重新检查。');
        state.results = Object.fromEntries(results);
        state.checkedAt = Date.now();
        state.notified = state.notified.filter(key => state.results[key] !== 'available');
        await saveJson(file, state);
      }
      if (manual || state.automatic) await remind(state);
      return officeStatus();
    }),
  };
}
