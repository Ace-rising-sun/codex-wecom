import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, saveJson } from './local.mjs';

const fileLimit = 20 * 1024 * 1024;
const imageLimit = 10 * 1024 * 1024;
const attachmentLimit = 10;

function inside(root, path) {
  const name = relative(root, path);
  return !isAbsolute(name) && name !== '..' && !name.startsWith(`..${sep}`);
}

function localPath(target, workspace) {
  try {
    const value = target.replace(/\\([\\()[\] <>])/gu, '$1').replace(/^sandbox:(?=\/)/u, '');
    if (value.startsWith('file:')) {
      const url = new URL(value);
      if (url.hash || url.search) return;
      const path = fileURLToPath(url);
      return extname(path) && !/:\d+(?::\d+)?$/u.test(path) ? path : undefined;
    }
    const decoded = decodeURIComponent(value);
    if (/^[a-z][a-z\d+.-]*:/iu.test(decoded) && !/^[a-z]:[\\/]/iu.test(decoded)) return;
    // Source citations and anchors describe locations, not deliverable files.
    if (/[?#]|:\d+(?::\d+)?$/u.test(decoded) || !extname(decoded)) return;
    return resolve(workspace, decoded);
  } catch {
    return undefined;
  }
}

// Mask examples before scanning links, while retaining offsets into the original reply.
function withoutCode(text) {
  let fence;
  return text.split(/(?<=\n)/u).map(line => {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      return ' '.repeat(line.length);
    }
    if (marker) {
      fence = marker;
      return ' '.repeat(line.length);
    }
    if (/^(?: {4}|\t)/u.test(line)) return ' '.repeat(line.length);
    return line.replace(/(`+)[\s\S]*?\1(?!`)/gu, match => ' '.repeat(match.length));
  }).join('');
}

function displayName(value) {
  return value.replace(/[\r\n\u0000-\u001f\u007f<>@]/gu, '_').replace(/[\\*_`\[\]]/gu, '\\$&').slice(0, 120) || '附件';
}

function linkEnd(text, start) {
  let depth = 1, angle = false;
  let targetStart = start;
  while (targetStart < text.length && /\s/u.test(text[targetStart])) targetStart++;
  for (let end = start; end < text.length; end++) {
    const char = text[end];
    if (char === '\\') { end++; continue; }
    if (char === '<' && end === targetStart) angle = true;
    if (char === '>') angle = false;
    if (!angle && char === '(') depth++;
    if (!angle && char === ')' && --depth === 0) return end;
  }
}

export function attachmentLinks(text, workspace) {
  const visible = withoutCode(text);
  const pattern = /!?\[([^\]\n]*)\]\(/gu;
  const attachments = [];
  let output = '';
  let cursor = 0;
  for (const match of visible.matchAll(pattern)) {
    if (match.index < cursor || (match.index > 0 && visible[match.index - 1] === '\\')) continue;
    const start = match.index + match[0].length;
    const end = linkEnd(visible, start);
    if (end === undefined) continue;
    const raw = text.slice(start, end).trim();
    const target = raw.startsWith('<') ? /^<([^>]+)>/u.exec(raw)?.[1]
      : raw.replace(/\s+["'][^\n]*["']$/u, '');
    if (!target) continue;
    const path = localPath(target, workspace);
    if (!path) continue;
    const name = basename(path);
    attachments.push({ path, name });
    output += text.slice(cursor, match.index) + `「${displayName(name)}」`;
    cursor = end + 1;
  }
  return { text: output + text.slice(cursor), attachments };
}

// A target may span many model deltas. Hold an incomplete link instead of
// briefly exposing its local path before the normal attachment renderer sees it.
export function attachmentPreview(text, workspace, { final = false } = {}) {
  const visible = withoutCode(text);
  let end = text.length;
  let note = '';
  for (const match of visible.matchAll(/!?\[([^\]\n]*)\]\(/gu)) {
    if (match.index > 0 && visible[match.index - 1] === '\\') continue;
    if (linkEnd(visible, match.index + match[0].length) === undefined) {
      end = match.index;
      if (final) note = `「${displayName(match[1] || '附件')}」（链接未完整）`;
      break;
    }
  }
  const label = /!?\[[^\]\n]*$/u.exec(visible);
  if (!final && label && (label.index === 0 || visible[label.index - 1] !== '\\')) end = Math.min(end, label.index);
  return attachmentLinks(text.slice(0, end), workspace).text + note;
}

function sensitive(path) {
  const parts = path.split(/[\\/]/u);
  return parts.some(part => /^(?:\.git|\.codex|\.agents|\.ssh|\.aws|\.config|\.kube|\.gnupg|\.azure)$/iu.test(part))
    || /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.encryption_key|credentials(?:\..*)?|auth\.json|id_(?:rsa|ed25519|dsa|ecdsa))$/iu.test(basename(path))
    || /\.(?:pem|key|p12|pfx)$/iu.test(path);
}

function imageType(data, path) {
  const extension = extname(path).toLowerCase();
  if (!['.png', '.jpg', '.jpeg'].includes(extension)) return 'file';
  const png = data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  const jpeg = data[0] === 255 && data[1] === 216 && data[2] === 255;
  if (!(extension === '.png' ? png : jpeg)) throw new Error('图片格式与扩展名不符');
  return data.length <= imageLimit ? 'image' : 'file';
}

export function deliveryContext(outputDirectory) {
  return [
    '本轮来自企微聊天。文字和本轮交付的图片、报告、文件会由插件通过机器人 WebSocket 长连接自动发回原聊天。',
    '生成成果后，在最终回复中给出简短说明及真实本地文件的 Markdown 链接：图片用 ![说明](<绝对路径>)，其他文件用 [文件名](<绝对路径>)。不要只给路径或让用户再说“发给我”。',
    `新成果优先保存到本轮产物目录 ${JSON.stringify(outputDirectory)}，也可以保存到工作目录。其他工具在外部目录生成的成果，先复制到本轮产物目录再链接。写文件按 Codex 正常权限流程处理。`,
    '只链接本轮需要交付的文件；不要把代码示例、源码定位、配置和凭据当作附件。每轮最多 10 个附件，单个不超过 20 MiB；PNG/JPEG 自动作为图片，其他格式作为文件。',
    '当前聊天的普通图片、文件交付不调用 wecom-cli，不需要查聊天 ID、CLI 身份或办公授权。CLI 仅用于按需办公操作或用户明确要求发送到其他聊天。',
    'CLI 报错仅代表对应办公接口失败，不能据此断言长连接媒体发送失败。插件在回执确认前负责附件发送；不要预先声称附件已发送。',
  ].join('\n');
}

export class MediaDelivery {
  constructor({ workspace, privateDirectory, protectedDirectories = () => [], outputDirectory, inputs, journal, client, recipient, maySend, log = () => {} }) {
    Object.assign(this, { workspace, privateDirectory, protectedDirectories, outputDirectory, inputs, journal, client, recipient, maySend, log });
  }

  async read(path) {
    const absolute = await realpath(path);
    const [workspace, privateDirectory, outputDirectory] = await Promise.all([
      realpath(this.workspace), realpath(this.privateDirectory), realpath(this.outputDirectory),
    ]);
    if (workspace !== this.workspace || outputDirectory !== this.outputDirectory) {
      throw new Error('可交付目录在任务开始后发生变化');
    }
    const ownFile = inside(outputDirectory, absolute) || this.inputs.has(absolute);
    const protectedRoots = await Promise.all(this.protectedDirectories().map(path => realpath(path).catch(error => {
      if (error.code === 'ENOENT') return resolve(path);
      throw error;
    })));
    if (protectedRoots.some(root => inside(root, absolute))) throw new Error('记忆存储不能作为普通任务附件发送，请使用记忆导出。');
    if (sensitive(path) || sensitive(absolute) || (!ownFile && (!inside(workspace, absolute) || inside(privateDirectory, absolute)))) {
      throw new Error('文件不在本轮可交付范围内');
    }
    const before = await stat(absolute);
    if (!before.isFile() || before.nlink > 1) throw new Error('仅可发送普通文件，不能发送硬链接');
    if (!before.size || before.size > fileLimit) throw new Error('文件为空或超过 20 MiB');
    const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat();
      if (before.ino !== opened.ino || before.dev !== opened.dev) throw new Error('文件在读取时发生变化');
      const data = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < data.length) {
        const { bytesRead } = await handle.read(data, length, data.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat();
      if (length !== before.size || after.mtimeMs !== before.mtimeMs || after.size !== before.size
        || await realpath(path) !== absolute) throw new Error('文件在读取时发生变化');
      const buffer = data.subarray(0, length);
      return { buffer, path: absolute, type: imageType(buffer, absolute), digest: createHash('sha256').update(buffer).digest('hex') };
    } finally {
      await handle.close();
    }
  }

  async send(attachments) {
    const records = await readJson(this.journal, []);
    const failures = [];
    const paths = new Set();
    let count = 0;
    for (const item of attachments) {
      if (paths.has(item.path)) continue;
      paths.add(item.path);
      if (!await this.maySend()) break;
      const label = displayName(item.name);
      if (++count > attachmentLimit) {
        failures.push(`${label}：本轮超过 10 个附件，未发送`);
        continue;
      }
      let record;
      let stage = 'read';
      try {
        const file = await this.read(item.path);
        // Identical content is sent once, including aliases and a repeated delivery call.
        if (records.some(entry => entry.digest === file.digest)) continue;
        record = { name: item.name, digest: file.digest, type: file.type, status: 'uploading' };
        records.push(record);
        await saveJson(this.journal, records);
        stage = 'upload';
        if (!await this.maySend()) {
          record.status = 'cancelled';
          await saveJson(this.journal, records);
          break;
        }
        const filename = basename(file.path).replace(/[\u0000-\u001f\u007f]/gu, '_');
        const uploaded = await this.client.uploadMedia(file.buffer, { type: file.type, filename });
        if (!uploaded?.media_id) throw new Error('素材上传未返回有效回执');
        if (!await this.maySend()) {
          record.status = 'cancelled';
          await saveJson(this.journal, records);
          break;
        }
        // Persist before sending: a crash or timeout must never trigger an automatic resend.
        record.status = 'receipt_unknown';
        await saveJson(this.journal, records);
        if (!await this.maySend()) {
          record.status = 'cancelled';
          await saveJson(this.journal, records);
          break;
        }
        stage = 'send';
        await this.client.sendMediaMessage(this.recipient, file.type, uploaded.media_id);
        record.status = 'sent';
        stage = 'record';
        await saveJson(this.journal, records);
      } catch (error) {
        const rejected = typeof error?.errcode === 'number' && error.errcode !== 0;
        const status = stage === 'send' ? (rejected ? 'rejected' : 'receipt_unknown')
          : stage === 'record' ? 'sent' : stage === 'upload' ? 'upload_failed' : 'unavailable';
        if (record) {
          record.status = status;
          await saveJson(this.journal, records).catch(() => this.log('附件回执记录未能保存'));
        }
        const reason = status === 'receipt_unknown' ? '发送回执未确认，请先核对聊天，未自动重发'
          : status === 'rejected' ? '长连接发送被企微拒绝'
          : status === 'upload_failed' ? '长连接素材上传失败'
          : status === 'sent' ? '已发送，回执记录保存失败'
          : '文件不可读、不在可交付范围内、大小或格式不符合要求';
        failures.push(`${label}：${reason}`);
        this.log(`附件交付：${status}`);
      }
    }
    return failures;
  }
}
