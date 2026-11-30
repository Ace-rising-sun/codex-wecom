import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixedPaths = new Set([
  '.agents/plugins/marketplace.json',
  '.github/workflows/ci.yml',
  '.gitignore',
  'LICENSE',
  'README.md',
  'install.mjs',
  'install.sh',
  'wecom-codex/.codex-plugin/plugin.json',
  'wecom-codex/.mcp.json',
  'wecom-codex/hooks/hooks.json',
  'wecom-codex/package.json',
  'wecom-codex/package-lock.json',
  'wecom-codex/third-party/wecom-cli-LICENSE',
  'wecom-codex/third-party/README.md',
]);
const sourcePaths = [
  /^docs\/[a-z0-9.-]+\.md$/,
  /^scripts\/[a-z0-9.-]+\.mjs$/,
  /^test\/[a-z0-9.-]+\.test\.mjs$/,
  /^wecom-codex\/(?:hooks|runtime)\/[a-z0-9.-]+\.(?:mjs|html|sh)$/,
  /^wecom-codex\/skills\/[a-z0-9-]+\/SKILL\.md$/,
  /^wecom-codex\/skills\/wecomcli-[a-z0-9-]+\/(?:references|scripts|assets)\/[a-zA-Z0-9_./-]+\.(?:md|py|json|jsx|slide|txt)$/,
];
const sensitiveContent = [
  /\/(?:Users|home|(?:private\/)?var\/folders)\/[^/\s"'<>]+/i,
  /\b[a-z]:[\\/]+Users[\\/]+[^\\/\s"'<>]+/i,
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/,
  /\b(?:gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|sk-[\w-]{20,})\b/,
  /\b(?:botId|secret|controlKey|accessToken)["']?\s*[:=]\s*["'][A-Za-z0-9_+./=-]{20,}["']/i,
];

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true });
let count = 0;

for (const entry of git('ls-files', '--stage', '-z').split('\0').filter(Boolean)) {
  const [metadata, path] = entry.split('\t');
  const match = /^100(?:644|755) ([a-f0-9]+) 0$/.exec(metadata);
  if (!match || (!fixedPaths.has(path) && !sourcePaths.some(pattern => pattern.test(path)))) {
    throw Error('公开源码检查失败：暂存区包含发布清单以外的文件、符号链接或待解决的冲突。');
  }
  const text = git('cat-file', 'blob', match[1]);
  if (text.includes('\0') || sensitiveContent.some(pattern => pattern.test(text))) {
    throw Error('公开源码检查失败：暂存区包含二进制内容、本机用户路径或疑似凭据。');
  }
  count++;
}

console.log(`公开源码检查通过（${count} 个文件）。`);
