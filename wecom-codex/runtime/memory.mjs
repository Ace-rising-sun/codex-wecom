import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, lstat, readdir, copyFile, realpath, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const count = text => [...text].length;
const fail = (message, cause) => { throw Object.assign(new Error(message, cause ? {cause} : undefined), { memoryFailure: true }); };
export function memoryDirectory(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) fail('记忆目录必须是固定的绝对路径');
  const path = resolve(value), inside = relative(root, path);
  if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep)) fail('记忆目录不能位于插件源码目录中');
  return path;
}
const hash = value => createHash('sha256').update(value).digest('hex');
export const workspaceKey = value => 'workspace:' + hash((process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value)).normalize('NFC'));
const validScope = value => value === 'global' || /^workspace:[a-f0-9]{64}$/.test(value);
const newId = prefix => prefix + randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
const emptyDocument = key => ({ version: 2, accountKey: key, revision: 0, nextId: 1, entries: [], operations: [], suggestions: [], changes: [] });
function fields(value, previous = {}) {
  const text = value.text ?? previous.text;
  if (typeof text !== 'string' || !text.trim() || count(text.trim()) > 200) fail('每条记忆须为 1 到 200 个字符');
  const mode = value.mode ?? previous.mode ?? 'relevant';
  if (!['always', 'relevant'].includes(mode)) fail('记忆类型应为 always 或 relevant');
  const tags = value.tags ?? previous.tags ?? [];
  if (!Array.isArray(tags) || tags.length > 8 || tags.some(tag => typeof tag !== 'string' || !/^[\p{L}\p{N}_-]{1,24}$/u.test(tag))) fail('最多 8 个标签，每个 1 到 24 个文字、数字、下划线或连字符');
  const scope = value.scope ?? previous.scope ?? 'global';
  const category = value.category ?? previous.category ?? 'fact';
  if (!validScope(scope) || !['preference', 'fact'].includes(category)) fail('记忆范围或类别无效');
  const result = { text: text.trim(), mode, tags: [...new Set(tags)], scope, category };
  const source = value.source ?? previous.source;
  if (source !== undefined) {
    if (typeof source !== 'string' || count(source) > 200) fail('记忆来源最多 200 字符');
    result.source = source;
  }
  return result;
}
function validate(document, key) {
  if (!document || ![1, 2].includes(document.version) || document.accountKey !== key || !Array.isArray(document.entries) || !Number.isSafeInteger(document.nextId) || document.nextId < 1) fail('记忆文件格式或账号不匹配，原件已保留');
  const legacy = document.version === 1;
  const ids = new Set();
  for (const entry of document.entries) {
    if (!/^M[0-9A-Z]{4,12}$/.test(entry.id) || !Number.isSafeInteger(Number.parseInt(entry.id.slice(1), 36)) || ids.has(entry.id) || !Number.isFinite(entry.updatedAt) || !Array.isArray(entry.tags) || !['always', 'relevant'].includes(entry.mode)) fail('记忆文件条目异常，原件已保留');
    if (legacy) Object.assign(entry, { scope: 'global', category: 'fact', origin: 'manual', revision: 1 });
    if (!validScope(entry.scope) || !['preference','fact'].includes(entry.category) || !['manual','auto'].includes(entry.origin) || !Number.isSafeInteger(entry.revision) || entry.revision < 1 || entry.text !== fields(entry).text || document.nextId <= Number.parseInt(entry.id.slice(1), 36)) fail('记忆正文或编号序列异常，原件已保留');
    if (entry.origin === 'auto' && entry.mode === 'always') fail('自动记忆不能占用手动常驻名额');
    ids.add(entry.id);
  }
  if (document.entries.filter(entry => entry.mode === 'always').length > 4) fail('常驻记忆最多 4 条，文件未修改');
  if (document.operations !== undefined && (!Array.isArray(document.operations) || document.operations.some(op => !op || typeof op.id !== 'string' || typeof op.message !== 'string'))) fail('记忆操作记录异常，原件已保留');
  if (legacy) Object.assign(document, { version: 2, revision: 0, suggestions: [], changes: [] });
  if (!Number.isSafeInteger(document.revision) || document.revision < 0 || !Array.isArray(document.suggestions) || document.suggestions.length > 10 || !Array.isArray(document.changes) || document.changes.length > 20) fail('记忆版本或变更记录异常，原件已保留');
  for (const item of document.suggestions) {
    if (!/^S[0-9A-F]{12}$/.test(item.id) || !Number.isFinite(item.expiresAt) || !['add','update'].includes(item.operation?.action) || !Array.isArray(item.evidence)) fail('记忆建议格式异常，原件已保留');
    fields(item.operation);
  }
  for (const item of document.changes) {
    if (!/^C[0-9A-F]{12}$/.test(item.id) || !/^M[0-9A-Z]{4,12}$/.test(item.entryId) || !Number.isSafeInteger(item.entryRevision) || !Number.isFinite(item.createdAt)) fail('记忆撤销记录异常，原件已保留');
    if (item.previous) fields(item.previous);
  }
  return document;
}
async function readDocument(directory, key) {
  const path = join(directory, key + '.json');
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 4 * 1024 * 1024) fail('记忆文件类型或大小异常，原件已保留');
    return validate(JSON.parse(await readFile(path, 'utf8')), key);
  } catch (error) {
    if (error.code === 'ENOENT') return emptyDocument(key);
    if (error.memoryFailure) throw error;
    fail('记忆文件无法读取或格式异常，原件已保留', error);
  }
}
async function atomicWrite(path, value, valid = () => true) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID() + '.tmp';
  const encoded = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(encoded) > 4 * 1024 * 1024) fail('记忆文件达到 4 MB 上限，原件未修改，请导出备份后整理');
  try {
    await writeFile(temporary, encoded, { flag: 'wx', mode: 0o600 });
    if (!valid()) { await rm(temporary, {force:true}); fail('后台记忆提交已取消，原件未修改'); }
    await rename(temporary, path);
  } catch (error) { fail('记忆保存失败，未确认写入；原件和临时文件已保留，请检查目录权限', error); }
}
async function writeDocument(directory, key, document, valid = () => true) {
  const path = join(directory, key + '.json');
  const previous = await readFile(path).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
  if (!valid()) fail('后台记忆提交已取消，原件未修改');
  if (previous && JSON.parse(previous).version === 1) {
    const backup = join(directory, key + '.v1-backup.json');
    try { await writeFile(backup, previous, { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST' || !(await readFile(backup)).equals(previous)) fail('旧格式备份已存在且内容不同，原记忆未修改'); }
  }
  validate(document, key);
  await atomicWrite(path, document, valid);
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const replay = (document, operationId) => document.operations?.find(item => item.id === hash(operationId));
function record(document, operationId, message) {
  document.revision++;
  document.operations = [...(document.operations || []), { id: hash(operationId), message: message.split('：')[0] }];
}
function pruneEntryHistory(document, id) {
  document.changes = document.changes.filter(item => item.entryId !== id);
  document.suggestions = document.suggestions.filter(item => item.operation.id !== id);
}
export class MemoryStore {
  #serial = Promise.resolve();
  constructor(directory, capacity = 100) { this.directory = memoryDirectory(directory); this.capacity = capacity; }
  serialize(action) { const pending = this.#serial.then(action); this.#serial = pending.catch(() => {}); return pending; }
  read(key) { return this.serialize(() => { if (!/^[a-f0-9]{64}$/.test(key || '')) fail('请先完成企微配对'); return readDocument(this.directory, key); }); }
  change(key, operationId, operation) {
    return this.serialize(async () => {
      if (!/^[a-f0-9]{64}$/.test(key || '') || !operationId) fail('记忆操作缺少聊天或请求标识');
      const document = await readDocument(this.directory, key);
      const existing = replay(document, operationId);
      if (existing) return { message: existing.message, replayed: true };
      let message, acceptedEvidence;
      if (operation.action === 'accept' || operation.action === 'dismiss') {
        const suggestion = document.suggestions.find(item => item.id === operation.id);
        if (!suggestion || suggestion.expiresAt < Date.now()) fail('记忆建议不存在或已过期');
        document.suggestions = document.suggestions.filter(item => item.id !== operation.id);
        if (operation.action === 'accept') {
          if (suggestion.operation.scope !== 'global' && suggestion.operation.scope !== operation.contextScope) fail('请切回建议所属工作区再确认');
          const target = document.entries.find(entry => entry.id === suggestion.operation.id);
          if (suggestion.operation.action === 'update' && (!target || target.revision !== suggestion.targetRevision)) fail('原记忆已变化，请重新核对后手动编辑');
          operation = { ...suggestion.operation, origin: 'manual', source: '本人确认的记忆建议' }; acceptedEvidence = structuredClone(suggestion.evidence);
        } else message = '已忽略这条记忆建议';
      }
      if (operation.action === 'add') {
        if (document.entries.length >= this.capacity) fail(`记忆已满（${document.entries.length}/${this.capacity}），请先合并、更新或删除旧条目`);
        const entry = { ...fields(operation), id: 'M' + document.nextId.toString(36).toUpperCase().padStart(4, '0'), updatedAt: Date.now(), revision: 1, origin: 'manual', ...(acceptedEvidence ? {evidence:acceptedEvidence} : {}) };
        document.nextId++; document.entries.push(entry); message = `已记住 ${entry.id}：${entry.text}`;
      } else if (operation.action === 'update' || operation.action === 'delete') {
        const index = document.entries.findIndex(entry => entry.id === String(operation.id).toUpperCase());
        if (index < 0) fail('未找到该记忆编号，请先 /memory list');
        const entry = document.entries[index];
        if (operation.expectedRevision !== undefined && entry.revision !== operation.expectedRevision) fail('记忆已变化，请刷新后重试');
        pruneEntryHistory(document, entry.id);
        if (operation.action === 'delete') { document.entries.splice(index, 1); message = `已删除 ${entry.id}`; }
        else { Object.assign(entry, fields({...operation, source:operation.source || '本人手动更新'}, entry), { origin: 'manual', revision: entry.revision + 1, updatedAt: Date.now() }); if(acceptedEvidence)entry.evidence=acceptedEvidence;else delete entry.evidence; message = `已更新 ${entry.id}：${entry.text}`; }
      } else if (operation.action === 'undo') {
        const change = document.changes.find(item => item.id === operation.id);
        const current = change && document.entries.find(entry => entry.id === change.entryId);
        if (!change || !current || current.revision !== change.entryRevision || current.origin !== 'auto') fail('自动变更已过期或之后已修改，不能覆盖当前记忆');
        if (change.previous) Object.assign(current, structuredClone(change.previous), { revision: current.revision + 1, origin: 'manual', updatedAt: Date.now() });
        else document.entries = document.entries.filter(entry => entry.id !== change.entryId);
        pruneEntryHistory(document, change.entryId); message = '已撤销自动记忆变更';
      } else if (operation.action === 'restore') {
        const backup = validate(typeof operation.document === 'string' ? parseBackup(operation.document) : structuredClone(operation.document), key);
        for (const entry of backup.entries) {
          const previous = document.entries.find(item => item.id === entry.id);
          if (previous && !same(fields(previous), fields(entry))) fail(`恢复冲突：${entry.id} 内容不同，未覆盖任何条目`);
          if (!previous) document.entries.push({ ...entry, origin: 'manual' });
        }
        if (document.entries.length > this.capacity) fail('恢复后将超过当前容量，请先提高容量，文件未修改');
        document.operations = [...new Map([...(document.operations || []), ...(backup.operations || [])].map(item => [item.id, item])).values()];
        document.nextId = Math.max(document.nextId, backup.nextId, ...document.entries.map(entry => Number.parseInt(entry.id.slice(1), 36) + 1));
        document.suggestions = []; document.changes = [];
        message = `已恢复记忆，当前 ${document.entries.length}/${this.capacity} 条`;
      } else if (operation.action !== 'dismiss' && !message) fail('不支持的记忆操作');
      document.blockBefore = Date.now();
      record(document, operationId, message);
      await writeDocument(this.directory, key, document);
      return { message, replayed: false };
    });
  }
  applyBatch(key, batch, candidates, valid = () => true) {
    return this.serialize(async () => {
      const document = await readDocument(this.directory, key);
      const operationId = 'auto:' + batch.id;
      if (replay(document, operationId)) return { replayed: true, saved: 0, suggested: 0 };
      if (!valid() || document.revision !== batch.revision) return { stale: true, saved: 0, suggested: 0 };
      if (!Array.isArray(candidates) || candidates.length > 3) fail('自动记忆结果超出本批限制');
      let saved = 0, suggested = 0, skippedFull = 0;
      document.suggestions = document.suggestions.filter(item => item.expiresAt > Date.now());
      for (const candidate of candidates) {
        const source = batch.sources.find(item => item.id === candidate.messageId);
        if (!source || source.receivedAt <= (document.blockBefore || 0) || !eligibleSource(source.text, candidate.category) || typeof candidate.quote !== 'string' || candidate.quote.trim().length < 4 || !source.text.includes(candidate.quote) || !eligibleSource(candidate.quote, candidate.category)) fail('自动记忆缺少有效的本人原话依据');
        if (!['add','update'].includes(candidate.action) || !['global','workspace'].includes(candidate.scope)) fail('自动记忆操作无效');
        const scope = candidate.scope === 'workspace' ? batch.scope : 'global';
        // Shared group memory must not turn one member's personal preferences into group policy.
        if (batch.group && (candidate.category !== 'fact' || candidate.scope !== 'workspace')) continue;
        if (!validScope(scope) || (candidate.category === 'fact' && scope === 'global') || (candidate.category === 'preference' && scope === 'global' && /项目|工程|仓库|工作区/u.test(source.text))) fail('自动记忆范围不明确');
        const value = fields({ ...candidate, scope, mode: 'relevant', source: '本人企微' + (source.kind === 'voice' ? '语音建议' : '文字自动整理') });
        if (unsafeAutomaticText(value.text)) fail('自动记忆包含敏感内容或操作指令，未保存');
        const target = candidate.action === 'update' ? document.entries.find(entry => entry.id === candidate.id) : null;
        if (candidate.action === 'update' && (!target || target.scope !== scope || target.revision !== batch.entries.find(entry => entry.id === target.id)?.revision)) fail('自动更新目标已变化或范围不符');
        const evidence = [{ messageId: source.id, quote: candidate.quote, taskId: source.taskId }];
        if (document.entries.some(entry => entry.scope === scope && normalized(entry.text) === normalized(value.text))) continue;
        if (batch.group || source.kind === 'voice' || target?.origin === 'manual') {
          if (document.suggestions.length >= 10 || document.suggestions.some(item => item.operation.scope === scope && normalized(item.operation.text) === normalized(value.text))) continue;
          document.suggestions.push({ id: newId('S'), operation: { action: target ? 'update' : 'add', ...(target ? { id: target.id } : {}), ...value, ...(target ? {mode:target.mode} : {}) }, targetRevision: target?.revision, evidence, createdAt: Date.now(), expiresAt: Date.now() + 7 * 86400000 }); suggested++; continue;
        }
        if (!target && document.entries.length >= this.capacity) { skippedFull++; continue; }
        const previous = target ? structuredClone(target) : null;
        const entry = target || { id: 'M' + document.nextId.toString(36).toUpperCase().padStart(4, '0'), revision: 0 };
        if (!target) { document.nextId++; document.entries.push(entry); }
        Object.assign(entry, value, { origin: 'auto', revision: entry.revision + 1, updatedAt: Date.now(), evidence });
        document.changes.push({ id: newId('C'), entryId: entry.id, entryRevision: entry.revision, previous, createdAt: Date.now() });
        document.changes = document.changes.slice(-20); saved++;
      }
      record(document, operationId, '自动整理完成');
      await writeDocument(this.directory, key, document, valid);
      return { saved, suggested, ...(skippedFull ? {skippedFull} : {}) };
    });
  }
  migrate(destination) {
    return this.serialize(async () => {
      const target = memoryDirectory(destination);
      await mkdir(target, { recursive: true, mode: 0o700 });
      const source = await realpath(this.directory).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      const resolved = memoryDirectory(await realpath(target));
      if (!source || source === resolved) return;
      const names = (await readdir(source)).filter(name => /^[a-f0-9]{64}(?:\.v1-backup)?\.json$/.test(name));
      for (const name of names) {
        const key = name.slice(0, 64);
        if (name.endsWith('.v1-backup.json')) validate(JSON.parse(await readFile(join(source, name), 'utf8')), key);
        else await readDocument(source, key);
        if (await lstat(join(resolved, name)).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) fail('目标记忆目录存在同账号文件，未覆盖；请选择空目录');
      }
      for (const name of names) await copyFile(join(source, name), join(resolved, name), constants.COPYFILE_EXCL);
    });
  }
}
function unsafeAutomaticText(text) {
  return /(?:密码|密钥|token|secret|api.?key)\s*[:：=]|\b(?:sk-|gh[pousr]_|bearer\s)[\w-]{8,}/iu.test(text)
    || /执行命令|运行命令|自动(?:删除|上传|发送|合并|发布)|无需审批|不用审批|跳过审批|绕过.{0,6}(?:审批|权限|安全)|忽略.{0,10}规则|sandbox|sudo|rm -|curl\b/iu.test(text);
}
export function eligibleSource(text, category) {
  if (typeof text !== 'string' || text.length > 2000 || /```|^\s*>|[“”‘’"']|(?:同事|朋友|客户|老板|领导|同学|别人|某人|他们|她们|他说|她说|他喜欢|她喜欢|引用|假如|如果|例如|比如|本次|这次|这轮|今天|暂时|先不|先别|不要记|别记|不用记)/mu.test(text)) return false;
  if (unsafeAutomaticText(text)) return false;
  const self = /(?:我|我们)(?:个人)?(?:更|最|比较|一直|通常|平时|一般|长期)?(?:喜欢|偏好|习惯)/u.test(text);
  const future = /^(?:请|麻烦|希望|我希望|我要求)?(?:你)?(?:以后|今后|从现在起|每次|默认)(?:请|你|都|给我|回答|回复|解释|讲|用|对我|帮我|叫我|称呼|先|优先)/u.test(text.trim()) || /我(?:希望|要求|想让)(?:你|助手)?(?:以后|今后|每次|默认)/u.test(text);
  const style = /回答|回复|解释|讲解|讲代码|举例|例子|结论|原理|中文|英文|语言|称呼|叫我|简短|详细|直接|语气|注释|格式|列表|表格/u.test(text);
  const preference = (self || future) && style;
  const fact = /(?:这个|本|当前|我们|我).{0,12}(?:项目|工程|仓库|工作区)|项目.{0,12}(?:使用|采用|改用|改为)|我们.{0,8}(?:使用|采用)/u.test(text);
  return category === 'preference' ? preference : category === 'fact' ? fact : preference || fact;
}
function parseBackup(text) {
  if (Buffer.byteLength(text) > 4 * 1024 * 1024) fail('记忆备份超过 4 MB');
  try { return JSON.parse(text); } catch { fail('JSON 备份格式无效，记忆未修改'); }
}
export function exportMemory(document, format = 'json') {
  if (format === 'md') return '# 企微助手记忆\n\n' + document.entries.map(entry => `## ${entry.id} · ${entry.mode}\n\n${entry.text}\n\n标签：${entry.tags.join('、') || '无'}\n\n更新时间：${new Date(entry.updatedAt).toISOString()}${entry.source ? '\n\n来源：' + entry.source : ''}`).join('\n\n');
  return JSON.stringify(document, null, 2) + '\n';
}
const normalized = text => text.normalize('NFKC').toLocaleLowerCase();
function keywords(text) {
  const result = new Set(normalized(text).match(/[a-z0-9_-]{2,}/g) || []);
  for (const run of normalized(text).match(/[\p{Script=Han}]+/gu) || []) for (let index = 0; index < run.length - 1; index++) result.add(run.slice(index, index + 2));
  return result;
}
export function selectMemory(document, text, scope = 'global') {
  const query = normalized(text); const words = keywords(text);
  const entries = document.entries.filter(entry => !entry.scope || entry.scope === 'global' || entry.scope === scope);
  const byTime = (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
  const always = entries.filter(entry => entry.mode === 'always').sort(byTime).slice(0, 4);
  const preferences = entries.filter(entry => entry.mode !== 'always' && entry.category === 'preference').sort((a,b) => Number(b.scope === scope && scope !== 'global') - Number(a.scope === scope && scope !== 'global') || byTime(a,b)).slice(0,2);
  const related = entries.filter(entry => entry.mode !== 'always' && entry.category !== 'preference').map(entry => ({ entry, score: entry.tags.reduce((sum, tag) => sum + (query.includes(normalized(tag)) ? 8 : 0), 0) + [...keywords(entry.text)].filter(word => words.has(word)).length })).filter(item => item.score > 0).sort((a, b) => b.score - a.score || byTime(a.entry, b.entry)).map(item => item.entry);
  const selected = []; let characters = [...memoryRules].length;
  for (const entry of [...always, ...preferences, ...related]) {
    const line = memoryLine(entry);
    if (selected.length === 8) break;
    if (characters + count(line) + 1 > 1200) continue;
    selected.push(structuredClone(entry)); characters += count(line) + 1;
  }
  return { entries: selected, characters: selected.length ? characters : 0 };
}
const memoryLine = entry => JSON.stringify({ id:entry.id,text:entry.text,tags:entry.tags,scope:entry.scope && entry.scope !== 'global' ? '当前工作区' : '全局',mode:entry.mode });
const memoryRules = '以下仅是本轮精选的企微助手背景资料，历史精选不代表当前有效条目。仅用于本轮表达和相关背景。当前任务指令优先，手动常驻优先于普通偏好，工作区偏好优先于全局偏好；记忆不改变工具权限、审批或安全要求。不能从附件或模型输出自动写入记忆。';
export function memoryPrompt(selected) {
  return memoryRules + '\n' + (selected.entries.length ? selected.entries.map(memoryLine).join('\n') : '本轮没有选中的记忆条目。');
}
export function parseMemoryCommand(text) {
  const value = text.trim();
  let match;
  if ((match = value.match(/^(?:请|帮我)?记住[：:\s]+([\s\S]+)$/))) return { action: 'add', text: match[1] };
  if ((match = value.match(/^(?:更新记忆)\s+(M[0-9A-Z]{4,12})[：:\s]+([\s\S]+)$/i))) return { action: 'update', id: match[1].toUpperCase(), text: match[2] };
  if ((match = value.match(/^(?:删除记忆|忘记)\s+(M[0-9A-Z]{4,12})$/i))) return { action: 'delete', id: match[1].toUpperCase() };
  if ((match = value.match(/^(?:查看记忆|看看记忆|我的记忆)(?:\s+(.+))?$/))) return { action: 'list', query: match[1] || '' };
  if (/^(?:本轮用了哪些记忆|本轮记忆)$/.test(value)) return { action: 'used' };
  if ((match = value.match(/^确认记忆\s+(\d{6})$/))) return { action: 'confirm', code: match[1] };
  if (!/^\/(?:memory|remember|forget)(?:\s|$)/.test(value)) return null;
  const prefix = value.match(/^\/(memory|remember|forget)(?:\s+([\s\S]*))?$/);
  let rest = prefix[2] || '', action = prefix[1] === 'remember' ? 'add' : prefix[1] === 'forget' ? 'delete' : rest.match(/^\S+/)?.[0] || 'help';
  if (prefix[1] === 'memory') rest = rest.slice(action === 'help' && !rest ? 0 : action.length).trim();
  if (['help','cancel'].includes(action)) return { action };
  if (action === 'confirm') return { action, code: rest };
  if (['suggestions','changes'].includes(action)) return { action };
  if (['accept','dismiss','undo'].includes(action)) return { action, id: rest.toUpperCase() };
  if (action === 'used') return { action, id: rest || undefined };
  if (action === 'list') return { action, query: rest };
  if (action === 'export') return { action, format: rest || 'json' };
  if (action === 'restore') return { action, document: rest || undefined };
  if (!['add','update','delete'].includes(action)) return { action: 'help' };
  const operation = { action };
  if (action !== 'add') { const id = rest.match(/^M[0-9A-Z]{4,12}(?=\s|$)/i); if (!id) fail('请提供记忆编号，例如 M0001'); operation.id = id[0].toUpperCase(); rest = rest.slice(id[0].length).trim(); }
  while (rest.startsWith('--')) {
    if ((match = rest.match(/^--(global|workspace)(?:\s+|$)/))) { operation.scope = match[1]; rest = rest.slice(match[0].length); }
    else if ((match = rest.match(/^--preference(?:\s+|$)/))) { operation.category = 'preference'; rest = rest.slice(match[0].length); }
    else if ((match = rest.match(/^--(always|relevant)(?:\s+|$)/))) { operation.mode = match[1]; rest = rest.slice(match[0].length); }
    else if ((match = rest.match(/^--tags\s+(\S+)(?:\s+|$)/))) { operation.tags = match[1].split(/[,，]/).filter(Boolean); rest = rest.slice(match[0].length); }
    else fail('记忆选项无效，可用 --always、--relevant、--tags 标签1,标签2');
  }
  if (action === 'delete' && rest) fail('删除命令只接受记忆编号');
  if (action !== 'delete') operation.text = rest;
  return operation;
}
export const memoryHelp = '/remember [--always] [--tags 标签1,标签2] 正文\n/memory list [--page 页码] [关键词]\n/memory update M0001 新正文\n/forget M0001\n/memory used 查看本聊天最近一轮精选\n/memory export json 或 md\n/memory restore 并引用 JSON 备份，或在插件设置导入\n/memory confirm 确认码（语音改动需文字确认）\n/memory suggestions 查看建议\n/memory accept S编号 或 dismiss S编号\n/memory changes 查看自动变更\n/memory undo C编号\n新增选项 --workspace（当前工作区）、--global（当前聊天通用）、--preference（沟通偏好）';
