import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { directory, isWindows } from './local.mjs';

const root = join(directory, 'package');
const launcher = join(root, 'runtime', 'cli.mjs');
const bin = isWindows ? join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'npm')
  : join(homedir(), '.local', 'bin');
const command = join(bin, isWindows ? 'wecom-cli.cmd' : 'wecom-cli');
const dshHome = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'));
const skills = join(dshHome, 'skills');
const source = join(root, 'skills');
const hash = text => createHash('sha256').update(text).digest('hex');
const inspect = path => lstatSync(path, { throwIfNoEntry: false });
const same = (a, b) => isWindows ? a.toLowerCase() === b.toLowerCase() : a === b;

function wrapper() {
  if (isWindows) return '@echo off\r\nsetlocal DisableDelayedExpansion\r\n"'
    + process.execPath.replaceAll('%', '%%') + '" "%LOCALAPPDATA%\\WeCom Codex\\package\\runtime\\cli.mjs" %*\r\n';
  return `#!/bin/sh
runtime=$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:0' "$HOME/Library/LaunchAgents/local.wecom-codex.plist" 2>/dev/null || true)
if [ ! -x "$runtime" ]; then runtime=node; fi
exec "$runtime" "$HOME/Library/Application Support/WeCom Codex/package/runtime/cli.mjs" "$@"
`;
}

// Keep the full skill and its relative references in the stable installed package.
// Flat entries work with DSH filesystem providers that skip symlinked directories.
function skillEntries() {
  return readdirSync(source).filter(name => /^wecomcli-[a-z-]+$/.test(name)).sort().map(name => {
    const file = join(source, name, 'SKILL.md');
    const header = readFileSync(file, 'utf8').split(/\r?\n---\r?\n/u)[0];
    const description = /^description: (.+)$/mu.exec(header)?.[1];
    if (!description || /^name: (.+)$/mu.exec(header)?.[1] !== name) {
      throw Error('企微技能说明不完整，请更新插件。');
    }
    const text = [
      '---', 'name: ' + name, 'description: ' + description, '---', '',
      '执行前读取下列完整技能。所有相对路径均以该文件所在目录为准。',
      file, '',
      '在 DSH 中使用下列入口替换技能里的 wecom-cli。不要另行安装或初始化，不要读取或展示凭据。',
      isWindows ? '& node "$env:LOCALAPPDATA\\WeCom Codex\\package\\runtime\\cli.mjs"' : 'node "$HOME/Library/Application Support/WeCom Codex/package/runtime/cli.mjs"',
      'DSH 不会自动回传附件。仅在用户明确要求时向企微发送。业务权限过期由本人在企微手动续期。', '',
    ].join('\n');
    return { path: join(skills, name + '.md'), alternate: join(skills, name), text };
  });
}

function entries(kind) {
  if (kind === 'command') return [{ path: command, text: wrapper(), alternate: isWindows ? join(bin, 'wecom-cli.ps1') : undefined }];
  if (kind === 'dsh') return skillEntries();
  throw Error('未知的共享选项。');
}

function marked(kind, text) {
  const marker = 'wecom-codex managed ' + hash(text);
  return kind === 'dsh' ? text + '<!-- ' + marker + ' -->\n'
    : isWindows ? text + 'rem ' + marker + '\r\n' : text + '# ' + marker + '\n';
}

function existing(kind, entry) {
  const stat = inspect(entry.path);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024) return false;
  const raw = readFileSync(entry.path, 'utf8');
  const body = raw.slice(0, raw.trimEnd().lastIndexOf('\n') + 1);
  return marked(kind, body) === raw ? raw : false;
}

export function sharingStatus() {
  const ready = existsSync(launcher) && existsSync(source);
  const result = { ready, bin, onPath: (process.env.PATH ?? '').split(delimiter)
    .some(p => p && same(resolve(p.replace(/^"|"$/g, '')), bin)), dshInstalled: existsSync(dshHome) };
  for (const kind of ['command', 'dsh']) {
    const items = ready ? entries(kind) : [];
    const values = items.map(item => existing(kind, item));
    result[kind] = {
      count: values.filter(Boolean).length, total: items.length,
      conflict: values.includes(false) || items.some(item => item.alternate && inspect(item.alternate)),
      outdated: items.some((item, i) => values[i] && values[i] !== marked(kind, item.text)),
    };
  }
  return result;
}

export function changeSharing({ kind, enabled }) {
  if (!['command', 'dsh'].includes(kind) || typeof enabled !== 'boolean') throw Error('请选择共享选项。');
  const status = sharingStatus();
  if (!status.ready) throw Error('请先安装并配置企微 Codex 后台。');
  if (enabled && kind === 'dsh' && !status.dshInstalled) throw Error('请先启动一次 DeepSeek Harness。');
  const items = entries(kind);
  if (!items.length) throw Error('未找到可共享的技能。');
  if (enabled && status[kind].conflict) throw Error('发现同名或已修改的文件，未覆盖。请先处理冲突。');
  const rollback = [];
  const write = (path, text) => writeFileSync(path, text, { flag: 'wx', mode: kind === 'command' ? 0o700 : 0o600 });
  try {
    for (const item of items) {
      const old = existing(kind, item);
      const next = enabled ? marked(kind, item.text) : null;
      if (old === false) {
        if (enabled) throw Error('共享入口已变化，请重新检查。');
        continue;
      }
      if (old === next) continue;
      if (old) {
        unlinkSync(item.path);
        rollback.push(() => write(item.path, old));
      }
      if (next) {
        mkdirSync(dirname(item.path), { recursive: true });
        write(item.path, next);
        rollback.push(() => { if (existing(kind, item) === next) unlinkSync(item.path); });
      }
    }
    return sharingStatus();
  } catch (cause) {
    let failed = false;
    for (const undo of rollback.reverse()) {
      try { undo(); } catch { failed = true; }
    }
    throw Error(failed ? '部分入口未能恢复，请检查共享状态。' : '未完成共享设置，请检查目录权限或同名文件。', { cause });
  }
}
