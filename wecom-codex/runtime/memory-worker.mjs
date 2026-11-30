import { randomUUID } from 'node:crypto';
import { eligibleSource } from './memory.mjs';
import { extractMemory } from './memory-extractor.mjs';

export class MemoryWorker {
  active = null;
  timer = null;
  generation = 0;
  constructor({ state, persist, store, settings, foreground, allowed, executable, connection, extract = extractMemory }) {
    Object.assign(this, { state, persist, store, settings, foreground, allowed, executable, connection, extract });
    state.memoryJobs ??= [];
    for (const job of state.memoryJobs) if (job.status === 'running') {
      job.status = 'unknown'; job.error = '上次整理结果未确认，不会自动重试';
      delete job.batch; delete job.candidates;
    }
  }
  status(key) {
    const jobs = this.state.memoryJobs.filter(job => job.context.key === key);
    const latest = jobs.at(-1);
    return { active: this.active?.key === key, pending: jobs.filter(job => ['pending', 'prepared'].includes(job.status)).length,
      latest: latest ? { status: latest.status, saved: latest.saved, suggested: latest.suggested,
        skippedFull: latest.skippedFull, error: latest.error, finishedAt: latest.finishedAt } : null };
  }
  async enqueue(job) {
    const settings = this.settings();
    if (!settings.enabled || !settings.autoMemory || job.memoryRevision === undefined || !job.memorySources?.length) return;
    const id = job.messageId;
    if (this.state.memoryJobs.some(item => item.id === id && item.context.key === job.memoryContext.key)) return;
    if (this.state.memoryJobs.filter(item => ['pending', 'prepared', 'running'].includes(item.status)).length >= 3) return;
    const document = await this.store.read(job.memoryContext.key);
    if (document.revision !== job.memoryRevision) return;
    const sources = job.memorySources.filter(source => eligibleSource(source.text) && source.receivedAt > (document.blockBefore || 0)).slice(0, 8);
    if (!sources.length) return;
    this.state.memoryJobs.push({ id, context: job.memoryContext, status: 'pending', createdAt: Date.now(),
      batch: { id: randomUUID(), group: job.memoryContext.group, scope: job.memoryScope, revision: document.revision,
        blockBefore: document.blockBefore || 0, entries: document.entries.filter(entry => entry.scope === 'global' || entry.scope === job.memoryScope).slice(-100), sources } });
    const current = this.state.memoryJobs.filter(item => ['pending', 'prepared', 'running'].includes(item.status));
    this.state.memoryJobs = [...current, ...this.state.memoryJobs.filter(item => !current.includes(item)).slice(-30)].sort((a, b) => a.createdAt - b.createdAt);
    await this.persist(); this.kick();
  }
  kick() {
    if (this.timer || this.active || !this.settings().enabled || !this.settings().autoMemory) return;
    this.timer = setTimeout(() => { this.timer = null; void this.drain().catch(() => console.error('记忆后台状态保存失败')); }, 500);
    this.timer.unref?.();
  }
  preempt() { this.generation++; this.active?.controller.abort(new Error('前台优先，已取消本次整理')); }
  async cancel() {
    this.preempt(); clearTimeout(this.timer); this.timer = null;
    for (const job of this.state.memoryJobs) if (['pending', 'prepared'].includes(job.status)) {
      job.status = 'cancelled'; delete job.batch; delete job.candidates;
    }
    await this.active?.done;
    await this.persist();
  }
  async drain() {
    if (this.active || !this.settings().enabled || !this.settings().autoMemory) return;
    if (this.foreground()) { this.kick(); return; }
    const job = this.state.memoryJobs.find(item => ['pending', 'prepared'].includes(item.status));
    if (!job) return;
    const controller = new AbortController();
    const generation = this.generation;
    const directory = this.store.directory;
    const done = Promise.withResolvers();
    this.active = { key: job.context.key, controller, done: done.promise };
    const valid = () => !controller.signal.aborted && generation === this.generation && this.settings().enabled
      && this.settings().autoMemory && directory === this.store.directory;
    try {
      if (!await this.allowed(job.context)) { job.status = 'cancelled'; return; }
      if (job.status === 'pending') {
        const document = await this.store.read(job.context.key);
        if (document.revision !== job.batch.revision) {
          if ((document.blockBefore || 0) !== job.batch.blockBefore) { job.status = 'stale'; return; }
          job.batch.revision = document.revision;
          job.batch.entries = document.entries.filter(entry => entry.scope === 'global' || entry.scope === job.batch.scope).slice(-100);
        }
        if (!valid()) { job.status = 'cancelled'; return; }
        job.status = 'running'; await this.persist();
        const connection = await this.connection();
        job.candidates = await this.extract({ connection, executable: this.executable, model: this.settings().model,
          batch: job.batch, signal: controller.signal });
        if (!valid()) { job.status = 'cancelled'; return; }
        job.status = 'prepared'; await this.persist();
      }
      if (!valid() || !await this.allowed(job.context)) { job.status = 'cancelled'; return; }
      const result = await this.store.applyBatch(job.context.key, job.batch, job.candidates, valid);
      Object.assign(job, result, { status: result.stale ? 'stale' : 'completed' });
    } catch (error) {
      job.status = controller.signal.aborted ? 'cancelled' : 'failed';
      job.error = controller.signal.aborted ? '前台任务或设置变更已取消整理'
        : error.memoryFailure ? error.message : '自动整理未完成，请检查 Codex 登录、版本和模型连接；未重跑用户任务';
      console.error('企微记忆整理：' + job.error);
    } finally {
      job.finishedAt = Date.now(); delete job.batch; delete job.candidates;
      try { await this.persist(); } finally { this.active = null; done.resolve(); this.kick(); }
    }
  }
}
