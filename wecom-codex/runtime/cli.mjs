import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { directory, prepareDirectory, readJson, saveJson } from './local.mjs';
import { ensureOfficeAuthorization, officeAuthorized, officeEnvironment } from './cli-auth.mjs';

const execute = promisify(execFile);
const packageRoot = join(directory, 'package');
const require = createRequire(join(packageRoot, 'package.json'));
const healthFile = join(directory, 'cli-health.json');
const checkInterval = 24 * 60 * 60_000;
let checking;

export function cliExecutable() {
  const manifest = require.resolve(`@wecom/cli-${process.platform}-${process.arch}/package.json`);
  return join(dirname(manifest), 'bin', process.platform === 'win32' ? 'wecom-cli.exe' : 'wecom-cli');
}

export function cliEnvironment(env) {
  const manifest = join(packageRoot, 'node_modules', '@wecom', `cli-${process.platform}-${process.arch}`, 'package.json');
  if (!existsSync(manifest)) return env;
  return { ...officeEnvironment(env), PATH: dirname(cliExecutable()) + delimiter + (env.PATH ?? '') };
}

export async function businessContext() {
  const root = fileURLToPath(new URL('../skills/', import.meta.url));
  const names = (await readdir(root)).filter(name => name.startsWith('wecomcli-')).sort();
  const entries = await Promise.all(names.map(async name => {
    const path = join(root, name, 'SKILL.md');
    const content = await readFile(path, 'utf8');
    const description = /^description: (.+)$/m.exec(content)?.[1] ?? name;
    return `${path} — ${description}`;
  }));
  return [
    '当前企微聊天的文字、图片与文件回复由插件的 WebSocket 长连接自动交付；最终回复链接本轮成果即可，不使用 CLI 消息或媒体接口。CLI 身份或权限错误不能用于判断长连接媒体能否发送。',
    '企微业务操作可使用以下随插件安装的官方 Skills。按用户任务读取对应 SKILL.md 及其引用，先读 wecomcli-shared。',
    `CLI 的固定入口为 node ${JSON.stringify(fileURLToPath(new URL('cli.mjs', import.meta.url)))}，也可使用 PATH 中的 wecom-cli。`,
    '业务使用本机 CLI 授权账号，群发言人的身份不会切换授权账号。向用户说明操作对象，遵守当前任务授权。',
    'auth show --status 只反映本地授权材料。实际业务权限不足或到期时，以业务错误为准，引导用户到插件设置检查机器人配置和企微后台权限。',
    ...entries,
  ].join('\n');
}

export async function cliStatus() {
  return {
    installed: existsSync(join(packageRoot, 'node_modules', '@wecom', 'cli')),
    authorized: await officeAuthorized(),
    renewing: existsSync(join(directory, 'cli-auth.lock')),
    health: await readJson(healthFile, null),
  };
}

export async function checkCliAuthorization({ force = false } = {}) {
  if (checking) return checking;
  checking = (async () => {
    const previous = await readJson(healthFile, null);
    if (!force && previous && Date.now() - previous.checkedAt < checkInterval && await officeAuthorized()) return previous;
    const auth = await ensureOfficeAuthorization({ force });
    if (auth.state === 'unconfigured') return { checkedAt: Date.now(), state: 'unconfigured' };
    if (auth.state === 'renewing') return { checkedAt: Date.now(), state: 'renewing' };
    let state = auth.state === 'ready' ? 'available' : auth.state;
    try {
      if (auth.state !== 'ready') throw Object.assign(new Error('Authorization is not ready'), { authState: state });
      await execute(cliExecutable(), ['identity', 'whoami'], {
        timeout: 20_000, windowsHide: true, maxBuffer: 512_000, env: officeEnvironment(process.env),
      });
    } catch (error) {
      let code;
      try { code = JSON.parse(String(error.stdout ?? '')).errcode; } catch { code = undefined; }
      state = error.authState ?? ([853004, 853005].includes(code) ? 'credentials_rejected'
        : [853006, 853007, 850001].includes(code) ? 'permission_required' : 'check_failed');
    }
    const health = { checkedAt: Date.now(), state };
    await prepareDirectory();
    await saveJson(healthFile, health);
    return health;
  })();
  try { return await checking; } finally { checking = undefined; }
}

if (import.meta.main) {
  try {
    const result = spawnSync(cliExecutable(), process.argv.slice(2), { stdio: 'inherit', windowsHide: true, env: officeEnvironment(process.env) });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } catch {
    console.error('内置企微工具无法启动，请重新运行插件安装程序。');
    process.exitCode = 1;
  }
}
