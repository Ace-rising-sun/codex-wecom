export function elapsedText(milliseconds) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  if (!seconds) return '不足 1 秒';
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分 ${seconds % 60} 秒`;
}

const stages = {
  commandExecution: '正在执行操作', fileChange: '正在修改文件', mcpToolCall: '正在调用工具',
  dynamicToolCall: '正在调用工具', webSearch: '正在查询资料', imageGeneration: '正在生成图片',
};

// A task owns its callback and stream id. Never share either across queued tasks or chats.
export class TaskReply {
  constructor({ stream, push, maySend, preview, summarize, limit = text => text, now = Date.now, onError = () => {} }) {
    Object.assign(this, { stream, push, maySend, preview, summarize, limit, now, onError });
    this.createdAt = now();
    this.lastSentAt = -Infinity;
    this.phase = '正在准备任务';
    this.queue = Promise.resolve();
  }

  serial(operation) {
    this.queue = this.queue.then(operation).catch(error => { this.onError(error); });
    return this.queue;
  }

  start(queued) {
    this.phase = queued ? '已接收，等待本会话前序任务或执行名额' : '已接收，正在准备任务';
    this.timer = setInterval(() => { void this.refresh(); }, 3000);
    this.timer.unref?.();
    return this.serial(async () => {
      if (!await this.maySend() || this.disposed) return this.dispose();
      try {
        await this.stream(this.status(), false);
        this.lastSentAt = this.now();
      } catch (error) {
        // An unknown receipt is not safe to retry. The final result is a separate delivery.
        this.detached = true;
        this.updatesFailed = true;
        throw error;
      }
    });
  }

  activate() {
    this.startedAt ??= this.now();
    this.phase = '正在准备任务';
  }

  stage(text) {
    if (!this.finishing && !this.disposed) this.phase = text;
  }

  event(method, params) {
    // Public commentary is intended for users. Reasoning events and tool output are never forwarded.
    const item = params.item;
    if (method === 'item/completed' && item?.type === 'agentMessage' && item.phase === 'commentary') {
      const text = this.summarize(item.text);
      if (text) this.stage(text);
    } else if (method === 'item/started' && stages[item?.type]) {
      this.stage(stages[item.type]);
    } else if (method === 'item/completed' && stages[item?.type]) {
      this.stage('正在分析执行结果');
    } else if (method === 'item/started' && item?.type === 'agentMessage' && item.phase === 'final_answer') {
      this.stage('正在整理回复');
    } else if (method === 'turn/started') this.stage('正在处理任务');
  }

  status() {
    const now = this.now();
    return this.startedAt === undefined
      ? `${this.phase}\n已等待 ${elapsedText(now - this.createdAt)}`
      : `${this.phase}\n已处理 ${elapsedText(now - this.startedAt)}`;
  }

  quoted(text) {
    return this.preview ? `> 本轮任务：${this.preview}\n\n${text}` : text;
  }

  refresh() {
    // Do not accumulate heartbeat writes while the socket or a permission check is slow.
    if (this.refreshing || this.finishing || this.disposed || this.updatesFailed) return this.queue;
    this.refreshing = true;
    return this.serial(async () => {
      try {
        if (this.finishing || this.disposed) return;
        if (!await this.maySend() || this.disposed) return this.dispose();
        const now = this.now();
        if (!this.detached && now - this.createdAt >= 5 * 60_000) {
          // WeCom's stream window is bounded; this never interrupts the Codex task.
          this.detached = true;
          this.lastSentAt = now;
          await this.stream(this.status() + '\n任务仍在进行，后续进度和结果会另行发送。', true);
          return;
        }
        const interval = this.detached ? 60_000 : this.lastPhase === this.phase ? 20_000 : 3000;
        if (now - this.lastSentAt < interval) return;
        this.lastSentAt = now;
        this.lastPhase = this.phase;
        if (this.detached) await this.push(this.quoted(this.status()));
        else await this.stream(this.status(), false);
      } catch (error) {
        this.updatesFailed = true;
        this.detached = true;
        throw error;
      } finally {
        this.refreshing = false;
      }
    });
  }

  finish(text) {
    if (this.finishing || this.disposed) return this.queue;
    this.finishing = true;
    clearInterval(this.timer);
    const finishedAt = this.now();
    const elapsed = elapsedText(finishedAt - (this.startedAt ?? this.createdAt));
    const wait = this.startedAt === undefined ? 0 : this.startedAt - this.createdAt;
    const result = `${this.limit(text)}\n\n⏱ 耗时：${elapsed}${wait >= 1000 ? `（另排队 ${elapsedText(wait)}）` : ''}`;
    return this.serial(async () => {
      if (!await this.maySend() || this.disposed) return this.dispose();
      // A delayed final result can outlive the stream even if no timer ran in between.
      if (this.now() - this.createdAt >= 6 * 60_000) this.detached = true;
      if (this.detached) await this.push(this.quoted(result));
      else await this.stream(result, true);
    });
  }

  dispose() {
    this.disposed = true;
    clearInterval(this.timer);
  }
}
