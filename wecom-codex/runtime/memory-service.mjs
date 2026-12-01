import { createHash, randomInt } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { directory } from './local.mjs';
import { lstat, realpath } from 'node:fs/promises';
import { MemoryStore, exportMemory, memoryHelp, memoryPrompt, selectMemory, workspaceKey } from './memory.mjs';
import { MemoryWorker } from './memory-worker.mjs';
import { readModelSettings, readPreferences, updatePreferences, validateMemorySettings } from './model-settings.mjs';

export function chatMemoryContext(config, state, sender, group) {
  if (!state.owner || !sender) throw new Error('请先完成企微私聊配对。');
  const key = createHash('sha256').update(JSON.stringify(['wecom-memory-v1', config.botId, group ? 'group' : 'private', group?.chatId ?? sender])).digest('hex');
  return { key, botId: config.botId, owner: state.owner, sender, group: Boolean(group), ...(group ? { chatId: group.chatId } : {}) };
}

export class MemoryService {
  constructor({ config, state, persist, foreground, allowed, app, history, extract }) {
    Object.assign(this, { config, state, persist, foreground, allowed, app, history, extract });
    this.confirmations = new Map();
    this.mutations = Promise.resolve();
    this.pendingMutations = 0;
    this.closing = false;
  }
  async initialize() {
    this.preferences = (await readPreferences()).memory;
    this.store = new MemoryStore(this.preferences.directory, this.preferences.capacity);
    this.model = (await readModelSettings()).model;
    this.worker = new MemoryWorker({ state: this.state, persist: this.persist, store: this.store,
      settings: () => ({ ...this.preferences, model: this.model }), foreground: this.foreground,
      allowed: this.allowed, executable: this.config.codex, extract: this.extract,
      connection: async () => {
        const result = await (await this.app()).request('config/read', { includeLayers: false }, 2000);
        if (!result.config) throw new Error('无法读取 Codex 连接配置');
        return result.config;
      } });
    await this.persist(); this.worker.kick();
  }
  protectedDirectories() { return [...new Set([this.preferences.directory, ...(this.state.memoryDirectories ?? [])])]; }
  scope() { return workspaceKey(this.config.workspace); }
  async contexts() {
    if (!this.state.owner) return [];
    const history = await this.history().catch(() => ({ threads: [] }));
    return [
      { ...chatMemoryContext(this.config, this.state, this.state.owner), label: '本人私聊' },
      ...this.state.groups.map((group, index) => {
        const title = history.threads.find(thread => thread.id === group.thread)?.title;
        return { ...chatMemoryContext(this.config, this.state, this.state.owner, group),
          label: `群聊 ${index + 1}${title ? ' · ' + title.slice(0, 36) : ''}` };
      }),
    ];
  }
  async desktopContext(key) {
    const contexts = await this.contexts();
    const context = key ? contexts.find(item => item.key === key) : contexts[0];
    if (!context) throw new Error('该记忆范围已不可用，请刷新列表或先完成私聊配对。');
    return context;
  }
  async list(context) {
    const document = await this.store.read(context.key);
    const relevant = scope => scope === 'global' || scope === this.scope();
    return { contextKey: context.key, group: context.group, scope: this.scope(),
      entries: document.entries.filter(entry => relevant(entry.scope)), used: document.entries.length,
      capacity: this.store.capacity, always: document.entries.filter(entry => entry.mode === 'always').length,
      suggestions: document.suggestions.filter(item => item.expiresAt > Date.now() && relevant(item.operation.scope)),
      changes: document.changes.map(({ id, entryId, createdAt }) => ({ id, entryId, createdAt })),
      learning: this.worker.status(context.key),
      lastUsed: this.state.memoryUsage?.[context.key] ?? null };
  }
  async desktopList(key) {
    const contexts = await this.contexts();
    const context = key ? contexts.find(item => item.key === key) : contexts[0];
    if (!context) throw new Error('该记忆范围已不可用，请刷新列表或先完成私聊配对。');
    return { ...await this.list(context), contexts: contexts.map(({ key, label, group }) => ({ key, label, group })) };
  }
  async export(context, format = 'json') {
    if (!['json', 'md'].includes(format)) throw new Error('导出格式可用 json 或 md。');
    return { text: exportMemory(await this.store.read(context.key), format), format };
  }
  serialize(action) {
    if (this.closing) return Promise.reject(new Error('企微后台正在更新，请稍后重新打开设置。'));
    this.pendingMutations++;
    const pending = this.mutations.then(action).finally(() => { this.pendingMutations--; });
    this.mutations = pending.catch(() => {});
    return pending;
  }
  async change(context, requestId, operation, fromVoice = false) {
    return this.serialize(async () => {
      if (!await this.allowed(context)) throw new Error('当前聊天的企微使用权限已撤销。');
      if (context.group && context.sender !== this.state.owner) throw new Error('本群共享记忆由配对账号管理，可用 /memory list 查看。');
      await this.worker.cancel();
      if (operation.expectedWorkspace && operation.expectedWorkspace !== this.scope()) throw new Error('工作目录已变化，请刷新记忆列表后重试。');
      const confirmationKey = JSON.stringify([context.key, context.sender]);
      if (operation.action === 'cancel') { this.confirmations.delete(confirmationKey); return { message: '已取消待确认记忆改动。' }; }
      if (fromVoice) {
        if (operation.action === 'confirm') return { message: '记忆改动请用本人文字确认：/memory confirm 确认码。' };
        for (const [key, pending] of this.confirmations) if (pending.expiresAt < Date.now()) this.confirmations.delete(key);
        const code = String(randomInt(100000, 1000000));
        this.confirmations.set(confirmationKey, { code, operation, requestId, scope: this.scope(), expiresAt: Date.now() + 300000 });
        return { message: `语音识别到记忆改动，尚未保存。\n${operation.action}${operation.id ? ' ' + operation.id : ''}${operation.text ? '：' + operation.text : ''}\n请核对后用文字发 /memory confirm ${code}，5 分钟内有效。` };
      }
      if (operation.action === 'confirm') {
        const pending = this.confirmations.get(confirmationKey);
        if (!pending || pending.expiresAt < Date.now() || pending.code !== operation.code) throw new Error('记忆确认码无效或已过期。');
        if (pending.scope !== this.scope()) throw new Error('工作目录已变化，请重新发起记忆改动。');
        operation = pending.operation; requestId = pending.requestId;
        this.confirmations.delete(confirmationKey);
      }
      const scope = operation.scope === 'workspace' ? this.scope() : operation.scope;
      const result = await this.store.change(context.key, requestId, { ...operation, ...(scope ? { scope } : {}), contextScope: this.scope(),
        ...(operation.action === 'add' ? { source: context.group ? '配对账号确认的本群记忆' : '本人企微文字' } : {}) });
      return this.preferences.enabled ? result : { ...result, message: result.message + '（记忆使用已关闭，开启后对新任务生效）' };
    });
  }
  async saveSettings(value) {
    return this.serialize(async () => {
      validateMemorySettings(value);
      const current = await readPreferences();
      const next = validateMemorySettings({ ...current.memory, ...value });
      let parent = next.directory;
      let existing;
      for (;;) {
        existing = await realpath(parent).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
        if (existing) break;
        parent = dirname(parent);
      }
      next.directory = resolve(existing, relative(parent, next.directory));
      validateMemorySettings(next);
      const privateRoot = await realpath(directory);
      const inside = (root, path) => {
        const name = relative(root, path);
        return !isAbsolute(name) && name !== '..' && !name.startsWith('..' + sep);
      };
      const reserved = await Promise.all(['tasks', 'attachments', 'package', 'cli-account'].map(async name => {
        const path = join(privateRoot, name);
        return realpath(path).catch(error => { if (error.code === 'ENOENT') return path; throw error; });
      }));
      if (inside(next.directory, privateRoot) || reserved.some(root => inside(root, next.directory) || inside(next.directory, root))) {
        throw new Error('记忆目录不能覆盖插件运行数据，请选择独立的记忆目录。');
      }
      // Keep private memory out of any Git checkout, including another project.
      for (let path = next.directory; ; path = dirname(path)) {
        const git = await lstat(join(path, '.git')).catch(error => { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; return null; });
        if (git) throw new Error('记忆目录不能位于 Git 仓库中，请选择本机私有目录。');
        if (dirname(path) === path) break;
      }
      await this.worker.cancel();
      if (next.directory !== this.store.directory) await this.store.migrate(next.directory);
      await updatePreferences({ memory: next });
      this.state.memoryDirectories = [...new Set([...this.protectedDirectories(), next.directory])];
      await this.persist();
      this.store.directory = next.directory; this.store.capacity = next.capacity;
      this.preferences = next;
      this.worker.kick();
      return next;
    });
  }
  async snapshot(job, query) {
    const context = chatMemoryContext(this.config, this.state, job.sender, job.group);
    job.memoryContext = context; job.memoryScope = this.scope();
    let selected = { entries: [], characters: 0 };
    try {
      if (this.preferences.enabled) {
        const document = await this.store.read(context.key);
        job.memoryRevision = document.revision;
        selected = selectMemory(document, query, job.memoryScope);
      }
    } catch {
      job.memoryError = '助手记忆暂不可用，本轮照常执行。请在插件设置中检查记忆存储。';
    }
    this.state.memoryUsage ??= {};
    this.state.memoryUsage[context.key] = { messageId: job.messageId, preview: job.memoryPreview, entries: selected.entries, at: Date.now() };
    this.state.memoryUsage = Object.fromEntries(Object.entries(this.state.memoryUsage).sort((a, b) => b[1].at - a[1].at).slice(0, 100));
    await this.persist();
    return (this.preferences.enabled ? '' : '本轮助手记忆已关闭，请忽略历史注入的记忆条目。\n') + memoryPrompt(selected);
  }
  source(job, text, kind = 'text') {
    if (!job.inputs && text) return { id: job.messageId, text, kind, taskId: job.messageId, receivedAt: job.receivedAt };
    return null;
  }
  async learn(job) {
    if (this.closing) return;
    this.model = (await readModelSettings()).model;
    await this.worker.enqueue(job);
  }
  async shutdown() {
    this.closing = true;
    await this.worker.cancel();
    await this.mutations;
  }
  async command(context, operation, requestId, fromVoice = false) {
    if (operation.action === 'help') return { message: memoryHelp + '\n私聊仅使用本人记忆；群聊只使用本群共享记忆，群记忆由配对账号管理。' };
    if (operation.action === 'export') return this.export(context, operation.format);
    if (operation.action === 'used') {
      if (operation.id) return { message: '请直接发送 /memory used 查看本聊天最近一轮的精选记忆。' };
      const used = this.state.memoryUsage?.[context.key];
      return { message: used ? `本聊天最近一轮精选 ${used.entries.length} 条记忆：${used.preview ? '\n任务　' + used.preview : ''}\n${used.entries.map(entry => `${entry.id} ${entry.text}`).join('\n')}` : '本聊天暂无记忆使用记录。' };
    }
    if (['list', 'suggestions', 'changes'].includes(operation.action)) {
      const data = await this.list(context);
      if (operation.action === 'suggestions') return { message: '待确认记忆建议：\n' + (data.suggestions.map(item => `${item.id} ${item.operation.text}\n/memory accept ${item.id} 或 /memory dismiss ${item.id}`).join('\n') || '暂无建议。') };
      if (operation.action === 'changes') return { message: '可撤销的自动变更：\n' + (data.changes.map(item => `${item.id} → ${item.entryId}，/memory undo ${item.id}`).join('\n') || '暂无变更。') };
      const paging = (operation.query ?? '').match(/^--page\s+(\d+)(?:\s+([\s\S]*))?$/u);
      const page = paging ? Number(paging[1]) : 1;
      const query = (paging ? paging[2] ?? '' : operation.query ?? '').toLocaleLowerCase();
      const entries = data.entries.filter(entry => `${entry.id} ${entry.text} ${entry.tags.join(' ')}`.toLocaleLowerCase().includes(query));
      const pages = Math.max(1, Math.ceil(entries.length / 8));
      if (!Number.isSafeInteger(page) || page < 1 || page > pages) throw new Error(`页码无效，可查看 1 到 ${pages} 页。`);
      return { message: `${context.group ? '本群' : '本人'}记忆 ${data.used}/${data.capacity} 条，第 ${page}/${pages} 页\n`
        + (entries.slice((page - 1) * 8, page * 8).map(entry => `${entry.id} [${entry.mode === 'always' ? '常驻' : '按需'}] ${entry.text}`).join('\n') || '暂无匹配记忆。') };
    }
    return this.change(context, requestId, operation, fromVoice);
  }
}
