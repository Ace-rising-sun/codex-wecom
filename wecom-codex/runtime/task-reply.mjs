import { clipUtf8, escapeThinkTags, streamContent } from './stream-content.mjs';

export function elapsedText(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (!seconds) return '不足 1 秒';
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分 ${seconds % 60} 秒`;
}

const stages = {
  commandExecution: ['正在执行操作', '操作已结束'], fileChange: ['正在修改文件', '文件修改已结束'],
  mcpToolCall: ['正在调用工具', '工具调用已结束'], dynamicToolCall: ['正在调用工具', '工具调用已结束'],
  webSearch: ['正在查询资料', '资料查询已结束'], imageGeneration: ['正在生成图片', '图片生成已结束'],
};

// A task owns its callback, stream and model item state; no lane is shared across chats.
export class TaskReply {
  constructor({ stream, push, maySend, preview, summarize, previewText = text => text,
    limit = text => text, now = Date.now, onError = () => {} }) {
    Object.assign(this, { stream, push, maySend, preview, summarize, previewText, limit, now, onError });
    this.createdAt = now(); this.lastSentAt = -Infinity;
    this.phase = '正在准备任务'; this.queue = Promise.resolve();
    this.items = new Map(); this.steps = []; this.body = ''; this.revision = 0;
  }

  serial(operation) {
    this.queue = this.queue.then(operation).catch(error => { this.onError(error); });
    return this.queue;
  }

  start(queued) {
    this.phase = queued ? '已接收，等待本会话前序任务或执行名额' : '已接收，正在准备任务';
    this.timer = setInterval(() => { void this.refresh(); }, 300);
    this.timer.unref?.();
    return this.serial(async () => {
      if (!await this.maySend() || this.disposed) return this.dispose();
      try {
        const revision = this.revision;
        await this.stream(this.content(false), false);
        this.lastSentAt = this.now(); this.lastRevision = revision;
      } catch (error) {
        this.detached = true; this.updatesFailed = true; clearInterval(this.timer);
        throw error;
      }
    });
  }

  bind(threadId, turnId) { this.threadId = threadId; this.turnId = turnId; }

  activate() { this.startedAt ??= this.now(); this.stage('正在准备任务', false); }

  stage(text, record = true) {
    if (this.finishing || this.disposed) return;
    this.phase = text; this.revision++;
    if (record && text && this.steps.at(-1) !== text) {
      this.steps = [...this.steps.slice(-3), text]; this.meaningful = true;
    }
  }

  event(method, params) {
    if (this.finishing || this.disposed) return;
    const turnId = params.turnId ?? params.turn?.id;
    if ((this.threadId && params.threadId && this.threadId !== params.threadId)
      || (this.turnId && turnId && this.turnId !== turnId)) return;
    const item = params.item;
    if (method === 'turn/started') { this.stage('正在处理任务', false); return; }
    if ((method === 'item/started' || method === 'item/completed') && stages[item?.type]) {
      this.stage(stages[item.type][method === 'item/started' ? 0 : 1]); return;
    }
    // Raw reasoning, tool arguments and tool output are deliberately not consumed.
    if (!['item/started', 'item/completed', 'item/agentMessage/delta', 'item/reasoning/summaryTextDelta'].includes(method)) return;
    if (item && !['agentMessage', 'reasoning'].includes(item.type)) return;
    const id = item?.id ?? params.itemId;
    if (!id) return;
    let entry = this.items.get(id);
    if (entry?.completed) return;
    if (!entry) {
      if (this.items.size >= 64) this.items.delete(this.items.keys().next().value);
      entry = { text: '', parts: new Map() }; this.items.set(id, entry);
    }
    if (item) {
      entry.type = item.type; entry.phase = item.phase;
      if (typeof item.text === 'string') entry.text = clipUtf8(item.text, 32_000, '');
      if (item.type === 'reasoning' && Array.isArray(item.summary)) {
        this.explanation = item.summary.filter(text => typeof text === 'string' && text.trim()).slice(-1)[0] ?? this.explanation;
      }
    }
    if (method === 'item/reasoning/summaryTextDelta' && typeof params.delta === 'string') {
      const index = params.summaryIndex;
      if (!Number.isSafeInteger(index) || index < 0) return;
      entry.parts.set(index, clipUtf8((entry.parts.get(index) ?? '') + params.delta, 6000, ''));
      if (entry.parts.size > 4) entry.parts.delete(entry.parts.keys().next().value);
      this.explanation = entry.parts.get(index);
    } else if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      entry.text = clipUtf8(entry.text + params.delta, 32_000, '');
    }
    if (entry.type === 'agentMessage') {
      if (entry.phase === 'commentary') this.explanation = entry.text;
      else if (entry.phase === 'final_answer' || (method === 'item/completed' && entry.phase == null)) {
        this.body = entry.text;
        this.stage('正在整理回复', false);
      }
    }
    if (this.explanation?.trim()) this.meaningful = true;
    if (method === 'item/completed') entry.completed = true;
    this.revision++;
  }

  status() {
    return this.startedAt === undefined
      ? `${this.phase}\n已等待 ${elapsedText(this.now() - this.createdAt)}`
      : `${this.phase}\n已处理 ${elapsedText(this.now() - this.startedAt)}`;
  }

  process(finish) {
    if (finish && !this.meaningful) return '';
    const explanation = this.explanation ? this.summarize(this.explanation) : '';
    const steps = this.steps.filter((text, index) => finish || index < this.steps.length - 1 || text !== this.phase)
      .map(text => '· ' + text).join('\n');
    return [explanation, steps, finish ? '本轮已结束' : this.status()].filter(Boolean).join('\n\n');
  }

  content(finish, text = this.body, footer = '', ended = finish) {
    return streamContent({ process: this.process(ended), text: ended ? text : this.previewText(text), footer, finish });
  }

  quoted(text) {
    return escapeThinkTags(this.preview ? `> 本轮任务：${this.preview}\n\n${text}` : text);
  }

  refresh() {
    // One in-flight frame and one revision counter coalesce all incoming deltas.
    if (this.refreshing || this.finishing || this.disposed || this.updatesFailed) return this.queue;
    const now = this.now();
    const interval = this.detached ? 60_000 : this.lastRevision === this.revision ? 20_000 : 300;
    if (now - this.lastSentAt < interval && (this.detached || now - this.createdAt < 5 * 60_000)) return this.queue;
    this.refreshing = true;
    return this.serial(async () => {
      try {
        if (this.finishing || this.disposed) return;
        if (!await this.maySend() || this.disposed) return this.dispose();
        const revision = this.revision;
        this.lastSentAt = this.now();
        if (!this.detached && this.now() - this.createdAt >= 5 * 60_000) {
          this.detached = true;
          await this.stream(this.content(true, this.body, '任务仍在进行，后续进度和结果会另行发送。', false), true);
        } else if (this.detached) await this.push(this.quoted(this.status()));
        else await this.stream(this.content(false), false);
        this.lastRevision = revision;
      } catch (error) {
        // An unknown receipt must not turn into a retry loop.
        this.updatesFailed = true; this.detached = true; clearInterval(this.timer);
        throw error;
      } finally { this.refreshing = false; }
    });
  }

  finish(text) {
    if (this.finishing || this.disposed) return this.queue;
    this.finishing = true; clearInterval(this.timer);
    const finishedAt = this.now();
    const elapsed = elapsedText(finishedAt - (this.startedAt ?? this.createdAt));
    const wait = this.startedAt === undefined ? 0 : this.startedAt - this.createdAt;
    const footer = `⏱ 耗时：${elapsed}${wait >= 1000 ? `（另排队 ${elapsedText(wait)}）` : ''}`;
    text = this.limit(this.previewText(text, true));
    return this.serial(async () => {
      if (!await this.maySend() || this.disposed) return this.dispose();
      if (this.now() - this.createdAt >= 6 * 60_000) this.detached = true;
      const pushFinal = () => {
        // Proactive Markdown is not assumed to support native thinking controls.
        const budget = 5500 - Buffer.byteLength(this.quoted('') + '\n\n' + footer);
        const body = clipUtf8(escapeThinkTags(text), budget);
        return this.push(this.quoted(body + '\n\n' + footer));
      };
      if (this.detached) return pushFinal();
      try { await this.stream(this.content(true, text, footer), true); }
      catch (error) {
        // Only an explicit expired-stream rejection proves the final was not
        // accepted. An unknown receipt must never trigger another delivery.
        if (error?.errcode !== 846608) throw error;
        if (!await this.maySend() || this.disposed) return this.dispose();
        this.detached = true;
        await pushFinal();
      }
    });
  }

  dispose() { this.disposed = true; clearInterval(this.timer); this.items.clear(); }
}
