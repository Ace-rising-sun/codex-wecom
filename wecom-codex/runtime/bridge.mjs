import { createServer } from 'node:http';
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { WSClient, generateReqId } from '@wecom/aibot-node-sdk';
import { Codex } from './codex.mjs';
import { businessContext } from './cli.mjs';
import { configFile, directory, isWindows, prepareDirectory, readJson, saveJson, socket, stateFile } from './local.mjs';
import { memberAccessModes, personaStyles, readMemberAccess, readModelSettings, readPreferences, shouldNotifyLocal } from './model-settings.mjs';
import { attachmentLinks, attachmentPreview, deliveryContext, MediaDelivery } from './media.mjs';
import { collectionCapacity, collectionProgress, collectionRejection, collectionWarning, textCharacters } from './collection.mjs';
import { MemoryService, chatMemoryContext } from './memory-service.mjs';
import { parseMemoryCommand } from './memory.mjs';
import { listHistory } from './history.mjs';
import { officeMonitor } from './office.mjs';
import { TaskReply } from './task-reply.mjs';

const config = await readJson(configFile);
const officeContext = await businessContext();
if (isWindows && !/^[a-f0-9]{64}$/.test(config.controlKey ?? '')) {
  throw new Error('Windows 后台缺少本机连接密钥。请重新运行安装程序。');
}
const controlAuthorization = isWindows ? Buffer.from(`Bearer ${config.controlKey}`) : undefined;
const previous = await readJson(stateFile, {});
const state = previous.botId === config.botId && previous.workspace === config.workspace
  ? previous : { botId: config.botId, workspace: config.workspace, seen: [], notices: [] };
state.groups ??= [];
state.direct ??= [];
let connected = false;
let closing = false;
let pairing;
let codex;
const loadedThreads = new Set();
const concurrentTasks = 2;
const waitingLimit = 4;
const running = new Map();
const waiting = [];
const drafts = new Map();
const maxDrafts = 16;
const admissions = new Map();
const runsByThread = new Map();
const approvals = new Map();
let writing = Promise.resolve();
const limit = 20 * 1024 * 1024;
const approvalMethods = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
]);

function save() {
  const snapshot = structuredClone(state);
  writing = writing.catch(() => {}).then(() => saveJson(stateFile, snapshot));
  return writing;
}

function inside(root, file) {
  const name = relative(root, file);
  return !isAbsolute(name) && name !== '..' && !name.startsWith(`..${sep}`);
}

function bounded(value, maxBytes = 5500) {
  let result = '';
  let bytes = 0;
  for (const char of value) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) return `${result}\n…`;
    result += char;
  }
  return result;
}

const client = new WSClient({
  botId: config.botId,
  secret: config.secret,
  scene: 1,
  maxReconnectAttempts: -1,
  maxAuthFailureAttempts: 2,
  logger: { debug() {}, info() {}, warn() {}, error() {} },
});
const office = officeMonitor({ canNotify: () => connected && !closing && Boolean(state.owner), notify });
const checkOffice = () => office.check().catch(() => console.error('企微办公授权检查未完成'));
setInterval(checkOffice, 60 * 60_000).unref();
client.on('authenticated', () => { connected = true; void checkOffice(); console.error('企微长连接认证成功'); });
client.on('disconnected', () => { connected = false; });
client.on('error', error => console.error(`企微连接事件：${error.name}`));

function reply(frame, text) {
  return client.replyStream(frame, generateReqId('codex'), bounded(text), true);
}

async function notify(text, recipient = state.owner) {
  if (!connected || !state.owner) throw new Error('企微连接和私聊配对均就绪后才能发消息');
  await client.sendMessage(recipient, { msgtype: 'markdown', markdown: { content: bounded(text) } });
}

function noticePreview(value) {
  if (typeof value !== 'string') return '';
  const firstLine = value.trim().split(/[\r\n\u2028\u2029]/u, 1)[0].trim();
  const masked = firstLine
    .replace(/https?:\/\/\S+/giu, '（链接）')
    .replace(/((?:api[ _-]?key|bot[ _-]?secret|secret|token|password|密码|密钥)\s*[:=：]\s*|\bbearer\s+)\S+/giu, '$1（已隐藏）')
    .replace(/\b(?:sk-[\w-]{16,}|gh[pousr]_[\w]{16,}|xox\w-[\w-]{16,})\b/gu, '（已隐藏）')
    .replace(/[@<>]/gu, char => ({ '@': '＠', '<': '＜', '>': '＞' })[char]);
  return bounded(masked, 240).replace(/\n…$/u, '…').replace(/[\\*_`\[\]]/gu, '\\$&');
}

async function notifyLocalTurn(threadId, turnId, cwd) {
  const app = await ensureCodex().catch(() => null);
  const [thread, turn] = app ? await Promise.all([
    app.request('thread/read', { threadId, includeTurns: false }).catch(() => undefined),
    app.request('thread/items/list', { threadId, turnId, limit: 8 }).catch(() => undefined),
  ]) : [];
  const title = noticePreview(thread?.thread?.name) || noticePreview(thread?.thread?.preview);
  const userMessage = turn?.data?.find(entry => entry.turnId === turnId && entry.item?.type === 'userMessage');
  const prompt = noticePreview(userMessage?.item.content?.find(item => item.type === 'text' && item.text?.trim())?.text);
  const lines = [title ? `**Codex 已回复 · ${title}**` : '**Codex 已回复**'];
  if (prompt && prompt !== title) lines.push(`本轮任务　${prompt}`);
  lines.push(`工作区　${noticePreview(basename(cwd))}`);
  if (shouldNotifyLocal(await readPreferences())) await notify(lines.join('\n'));
}

async function memberMayUse(sender, isGroup) {
  if (!state.owner) return false;
  if (sender === state.owner) return true;
  const mode = await readMemberAccess();
  return mode === memberAccessModes.all || (isGroup && mode === memberAccessModes.group);
}

async function mayContinue(conversation, sender) {
  const isGroup = Boolean(conversation.chatId);
  return await memberMayUse(sender, isGroup) && (!isGroup || state.groups.includes(conversation));
}

async function handlePair(frame, code) {
  if (state.owner || !pairing || Date.now() > pairing.expires || code !== pairing.code) return;
  pairing = undefined;
  state.owner = frame.body.from.userid;
  await save();
  await reply(frame, '配对成功。发 /ping 检查连接，也可以直接发任务给 Codex。');
}

function clearApproval(run, pending) {
  if (run.approval !== pending) return false;
  clearTimeout(pending.timer);
  approvals.delete(pending.code);
  run.approval = undefined;
  return true;
}

function answerApproval(run, pending, accept) {
  if (!clearApproval(run, pending)) return false;
  const answer = pending.method === 'item/permissions/requestApproval'
    ? { permissions: accept ? pending.permissions ?? {} : {}, scope: 'turn' }
    : { decision: accept ? 'accept' : 'decline' };
  run.job.response?.stage('正在继续处理任务');
  run.app.respond(pending.id, answer);
  return true;
}

function finishRun(run, status) {
  if (run.finished) return;
  run.finished = true;
  clearTimeout(run.timer);
  if (run.approval) clearApproval(run, run.approval);
  run.done.resolve(status);
}

function onCodexEvent(app, { id, method, params }) {
  const run = runsByThread.get(params?.threadId);
  const eventTurn = params?.turn?.id ?? params?.turnId;
  const matches = run?.app === app && !run.finished && (!run.turnId || !eventTurn || run.turnId === eventTurn);
  if (id !== undefined) {
    if (!approvalMethods.has(method)) {
      if (method === 'item/tool/requestUserInput') app.respond(id, { answers: {} });
      else if (method === 'mcpServer/elicitation/request') app.respond(id, { action: 'decline', content: null });
      else app.reject(id);
      return;
    }
    if (!matches || run.approval || run.stopReason) {
      app.respond(id, method === 'item/permissions/requestApproval'
        ? { permissions: {}, scope: 'turn' } : { decision: 'decline' });
      return;
    }
    let code;
    do {
      code = String(randomInt(100_000, 1_000_000));
    } while (approvals.has(code));
    const pending = { id, method, code, permissions: params.permissions, run };
    const decline = () => {
      try {
        answerApproval(run, pending, false);
      } catch {
        console.error('未能拒绝已过期的企微权限请求');
      }
    };
    pending.timer = setTimeout(decline, 90_000);
    run.job.response?.stage('等待配对账号确认权限');
    run.approval = pending;
    approvals.set(code, pending);
    const detail = bounded(params.command ?? params.reason ?? '请确认 Codex 请求的一次性权限。', 1000);
    const context = run.job.group ? '群聊任务' : '私聊任务';
    const task = noticePreview(run.taskPreview);
    void mayContinue(run.job.conversation, run.job.sender).then(allowed => {
      if (run.approval !== pending) return;
      if (!allowed) return decline();
      return notify(`Codex 等待批准 · ${context}${task ? `\n任务　${task}` : ''}\n${detail}\n\n回复 /approve ${code} 或 /reject ${code}，90 秒内有效。`);
    }).catch(decline);
    return;
  }
  if (!matches) return;
  if (method === 'turn/started') beginRun(run, eventTurn);
  if (!run.turnId && eventTurn) return;
  run.job.response?.event(method, params);
  if (method === 'item/completed' && run.job.response?.isAnswer(params.item)) {
    run.answer = params.item.text;
  }
  if (method === 'turn/completed') finishRun(run, params.turn.status);
}

async function ensureCodex() {
  if (!codex) {
    const instance = new Codex({
      executable: config.codex, directory: config.workspace,
      onEvent(event) {
        if (codex === instance) onCodexEvent(instance, event);
      },
      onExit(app) {
        if (codex !== app) return;
        codex = undefined;
        loadedThreads.clear();
        for (const run of runsByThread.values()) {
          if (run.app === app) finishRun(run, 'failed');
        }
      },
    });
    codex = instance;
  }
  const instance = codex;
  try {
    await instance.ready;
    return instance;
  } catch (error) {
    instance.close();
    throw error;
  }
}

async function sendInterrupt(run) {
  if (run.finished) return;
  try {
    if (run.approval) answerApproval(run, run.approval, false);
    await run.app.request('turn/interrupt', { threadId: run.threadId, turnId: run.turnId });
  } catch (error) {
    if (run.finished) return;
    run.stopReason = undefined;
    throw error;
  }
}

async function interrupt(run, reason = 'manual') {
  if (run.finished || run.stopReason) return;
  run.stopReason = reason;
  if (run.turnId) await sendInterrupt(run);
}

function beginRun(run, turnId) {
  if (!turnId || run.turnId || run.finished) return;
  run.turnId = turnId;
  run.job.response?.bind(run.threadId, turnId);
  run.job.ready.resolve(run);
  if (run.stopReason) {
    void sendInterrupt(run).catch(() => console.error('未能停止企微任务'));
    return;
  }
  if (run.timeoutMinutes > 0) {
    run.timer = setTimeout(() => {
      void interrupt(run, 'timeout').catch(async () => {
        if (!run.finished) run.job.response?.stage(`本轮达到 ${run.timeoutMinutes} 分钟执行时限，暂未确认停止。`);
      }).catch(() => console.error('未能发送执行时限提示'));
    }, run.timeoutMinutes * 60_000);
  }
}

function withoutMention(text) {
  return text.replace(/^@[^@\r\n\u2005]+[\u2005\r\n]+\s*|^@\S+(?:\s+|$)/u, '').trim();
}

function messageInput(frame, cleanText) {
  const message = frame.body;
  const items = [];
  const description = cleanText ?? message.text?.content ?? message.voice?.content ?? '';
  if (description) items.push({ type: 'text', text: description });
  const quoted = message.quote?.text?.content;
  if (quoted) items.push({ type: 'text', text: `引用消息：\n${quoted}` });
  const mixed = message.mixed?.msg_item ?? [];
  const mixedImages = mixed.map(item => item.image).filter(Boolean);
  const media = [
    { item: message.image ?? message.file ?? message.video, image: Boolean(message.image) },
    { item: message.quote?.image ?? message.quote?.file, image: Boolean(message.quote?.image) },
    ...mixedImages.map(item => ({ item, image: true })),
  ].filter(entry => entry.item);
  for (const item of mixed) {
    if (item.text?.content) items.push({ type: 'text', text: item.text.content });
  }
  return { items, media };
}

async function prepareDelivery(job) {
  if (!job.deliveryReady) job.deliveryReady = (async () => {
    const root = join(directory, 'tasks', randomUUID());
    job.outputDirectory = join(root, 'files');
    job.inputFiles = new Set();
    await mkdir(job.outputDirectory, { mode: 0o700, recursive: true });
    job.outputDirectory = await realpath(job.outputDirectory);
    job.delivery = new MediaDelivery({
      workspace: config.workspace, privateDirectory: directory, outputDirectory: job.outputDirectory,
      inputs: job.inputFiles, journal: join(root, 'delivery.json'), client,
      protectedDirectories: () => memory.protectedDirectories(),
      recipient: job.group?.chatId ?? job.sender,
      maySend: async () => connected && !job.cancelDelivery && !job.run?.stopReason
        && await mayContinue(job.conversation, job.sender),
      log: message => console.error(message),
    });
  })();
  await job.deliveryReady;
}

async function removeInputFiles(inputs) {
  await Promise.all(inputs.flatMap(input => input.files ?? []).map(path => rm(path, { force: true })))
    .catch(() => console.error('未能清理暂存材料的附件'));
}

async function prepareInput(input, remainingBytes = Infinity) {
  if (input.files) return input;
  const items = [...input.items];
  const files = [];
  let attachmentBytes = 0;
  try {
    for (const { item, image } of input.media) {
      const { buffer, filename } = await client.downloadFile(item.url, item.aeskey);
      const reason = buffer.length > limit ? '单个附件超过 20 MiB'
        : attachmentBytes + buffer.length > remainingBytes ? '附件总量超过本批剩余容量' : undefined;
      if (reason) throw Object.assign(new Error(reason), { collectionReason: reason });
      const root = join(directory, 'attachments');
      await mkdir(root, { mode: 0o700, recursive: true });
      const name = basename(filename || 'attachment').replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 75);
      const path = join(root, `${generateReqId('attachment')}-${name}`);
      const handle = await open(path, 'wx', 0o600);
      files.push(path);
      try { await handle.writeFile(buffer); } finally { await handle.close(); }
      attachmentBytes += buffer.length;
      if (image || /\.(png|jpe?g|gif|webp)$/i.test(name)) {
        items.push({ type: 'localImage', path });
      } else {
        items.push({ type: 'text', text: `企微附件已保存到本机，请按需读取 ${JSON.stringify(path)}。` });
      }
    }
    return { items, media: [], files, attachmentBytes };
  } catch (error) {
    await removeInputFiles([{ files }]);
    throw error;
  }
}

async function codexInput(inputs, job) {
  const items = [];
  for (const input of inputs) {
    if (job.stopRequested) break;
    const prepared = await prepareInput(input);
    items.push(...prepared.items);
    for (const path of prepared.files) job.inputFiles.add(await realpath(path));
  }
  return items;
}

function clearChatDrafts(key) {
  for (const [id, draft] of drafts) {
    if (draft.key === key) {
      drafts.delete(id);
      void removeInputFiles(draft.inputs);
    }
  }
}

async function collectMessage(draft, input, allowed) {
  if (!input.items.length && !input.media.length) return '请发送文字、截图或附件。';
  const { collectionLimits: limits } = await readPreferences();
  const preview = noticePreview(input.items.find(item => item.type === 'text')?.text) || '图片/附件';
  const rejected = reason => `未收集本条「${preview}」：${reason}。已保留前 ${draft.inputs.length} 条材料。可发 /analyze 处理本批，或调整插件的材料收集设置后重发本条。`;
  const reason = collectionRejection(draft, input, limits);
  if (reason) return rejected(reason);
  let prepared;
  try {
    prepared = await prepareInput(input, limits.maxAttachmentMiB * 1024 * 1024 - draft.attachmentBytes);
  } catch (error) {
    return rejected(error.collectionReason ?? '附件未能下载，本条文字和附件均未加入');
  }
  if (!await allowed()) {
    await removeInputFiles([prepared]);
    return;
  }
  draft.inputs.push(prepared);
  draft.mediaCount += input.media.length;
  draft.textChars += textCharacters(input);
  draft.attachmentBytes += prepared.attachmentBytes;
  return `已收集 ${draft.inputs.length} 条材料（${collectionProgress(draft)}）。${collectionWarning(draft, limits)}`;
}

async function runTask(job, items) {
  if (job.stopRequested) return '任务已停止。';
  const { conversation, sender, messageId } = job;
  const [{ model, reasoningEffort: effort }, { persona, taskTimeoutMinutes }] =
    await Promise.all([readModelSettings(), readPreferences()]);
  const instruction = persona.style === 'custom' ? persona.instructions : personaStyles[persona.style].instruction;
  job.memoryPreview = noticePreview(job.text || items.find(item => item.type === 'text')?.text);
  const memoryContext = await memory.snapshot(job, items.filter(item => item.type === 'text').map(item => item.text).join('\n'));
  const source = memory.source(job, job.text || job.frame.body.voice?.content, job.frame.body.msgtype === 'voice' ? 'voice' : 'text');
  job.memorySources = source ? [source] : [];
  const additionalContext = {
    'wecom-codex-business': { kind: 'application', value: officeContext },
    'wecom-codex-delivery': { kind: 'application', value: deliveryContext(job.outputDirectory) },
    'wecom-codex-memory': { kind: 'application', value: memoryContext },
    'wecom-codex-progress': { kind: 'application', value: '处理较长任务时，在阶段变化或完成阶段性验证时，用 commentary 给出一两句面向用户的进度，说明已确认什么、正在做什么。不要输出内部推理、敏感数据、命令原文或本机绝对路径。最终回答正常输出，耗时由插件追加。' },
    'wecom-codex-persona': {
      kind: 'application',
      value: `本轮企微回复的人设如下，以它为准。只用于称呼、语气和表达方式。任务、权限和准确性要求照常。长期记忆由插件管理，只有明确的保存确认才表示已写入；不要从附件或模型回答写记忆，不能声称已自动保存。需要显式保存时，引导用户发送“记住：正文”或在插件设置中管理。\n${instruction}`,
    },
  };
  if (job.stopRequested) return '任务已停止。';
  const app = await ensureCodex();
  if (job.stopRequested) return '任务已停止。';
  let threadId = conversation.thread;
  if (!threadId) {
    const created = await app.request('thread/start', {
      cwd: config.workspace, model, sandbox: 'read-only', approvalPolicy: 'on-request',
      serviceName: 'wecom-codex',
    });
    threadId = created.thread.id;
  } else if (!loadedThreads.has(threadId)) {
    await app.request('thread/resume', {
      threadId, model, excludeTurns: true, sandbox: 'read-only', approvalPolicy: 'on-request',
    });
    if (app === codex) loadedThreads.add(threadId);
  }

  if (!await mayContinue(conversation, sender)) return;
  if (job.stopRequested) return '任务已停止。';
  if (app !== codex || runsByThread.has(threadId)) throw new Error('Codex 会话暂时不可用');
  if (!conversation.thread) {
    // The thread belongs to this chat even if its first turn later fails or is stopped.
    conversation.thread = threadId;
    loadedThreads.add(threadId);
    await save();
  }
  if (!await mayContinue(conversation, sender)) return;
  if (job.stopRequested) return '任务已停止。';
  if (app !== codex) throw new Error('Codex 会话暂时不可用');
  const run = {
    job, app, threadId, timeoutMinutes: taskTimeoutMinutes, done: Promise.withResolvers(),
    taskPreview: items.find(item => item.type === 'text')?.text,
  };
  job.run = run;
  runsByThread.set(threadId, run);
  try {
    // Once a turn is submitted, only that turn's completion, interruption, or server exit ends it.
    job.submitted = true;
    const started = app.request('turn/start', {
      threadId, input: items, model, effort, summary: 'auto', clientUserMessageId: messageId, additionalContext,
    }, 0).then(result => beginRun(run, result.turn.id));
    await Promise.race([started, run.done.promise]);
    const status = await run.done.promise;
    if (status === 'completed') {
      job.completed = !run.stopReason;
      return [run.answer || '本轮已完成。', job.memoryError].filter(Boolean).join('\n\n');
    }
    if (status === 'interrupted') return run.stopReason === 'timeout'
      ? `本轮达到设置的 ${run.timeoutMinutes} 分钟执行时限，已停止。` : '任务已停止。';
    return 'Codex 本轮执行失败。';
  } finally {
    finishRun(run, 'failed');
    runsByThread.delete(threadId);
  }
}

async function publish(job, result, deliver = false) {
  const allowed = async () => !job.cancelDelivery && await mayContinue(job.conversation, job.sender);
  if (!await allowed()) return;
  const recipient = job.group?.chatId ?? job.sender;
  const message = deliver ? attachmentLinks(result, config.workspace) : { text: result, attachments: [] };
  // A text failure must not prevent otherwise deliverable media from reaching this chat.
  try {
    const text = message.text.trim() || '本轮成果如下。';
    if (job.response) await job.response.finish(text);
    else await reply(job.frame, text);
  } catch {
    console.error('企微任务正文回执未确认，未自动重发');
  }
  if (!message.attachments.length) return;
  job.delivering = true;
  try {
    const failures = await job.delivery.send(message.attachments);
    if (failures.length && await allowed()) await notify(`附件交付情况：\n${failures.join('\n')}`, recipient);
  } finally {
    job.delivering = false;
  }
}

async function executeJob(job) {
  const { conversation, sender, group, frame, text } = job;
  if (!await mayContinue(conversation, sender)) return;
  if (text === '/new') {
    loadedThreads.delete(conversation.thread);
    delete conversation.thread;
    await save();
    const result = '下条消息将从新会话开始。';
    return group ? publish(job, result) : reply(frame, result);
  }
  job.response?.activate();
  await job.ack;
  if (job.stopRequested) return publish(job, '任务已停止。');
  await prepareDelivery(job);
  const inputs = job.inputs ?? [messageInput(frame, group && frame.body.text ? text : undefined)];
  const items = job.preparedItems ?? await codexInput(inputs, job);
  if (job.stopRequested) return publish(job, '任务已停止。');
  if (!items.length) return publish(job, '请发送文字、截图或附件。');
  if (!await mayContinue(conversation, sender)) return;
  if (!job.ack) await reply(frame, '已接收，Codex 正在处理。');
  job.response?.stage('正在连接 Codex');
  const result = await runTask(job, items);
  if (result !== undefined) await publish(job, result, job.completed).catch(() => console.error('企微任务结果发送失败'));
  if (job.completed && await mayContinue(conversation, sender)) {
    await memory.learn(job).catch(() => console.error('企微记忆整理未能排队，任务结果已保留'));
  }
}

function dispatchJobs() {
  while (running.size < concurrentTasks) {
    const index = waiting.findIndex(job => !running.has(job.key));
    if (index < 0) return;
    const [job] = waiting.splice(index, 1);
    running.set(job.key, job);
    void executeJob(job).catch(async error => {
      console.error(`处理任务失败：${error.name}`);
      await publish(job, '这次任务未能完成，可以发送 /status 检查连接。').catch(() => {});
    }).finally(async () => {
      if (job.stopRequested && !job.submitted) {
        await removeInputFiles([...(job.inputs ?? []), { files: [...(job.inputFiles ?? [])] }]);
      }
      job.response?.dispose();
      job.ready.resolve();
      running.delete(job.key);
      dispatchJobs();
      memory.worker.kick();
    });
  }
}

function enqueue(job) {
  if (waiting.length >= waitingLimit && (running.size >= concurrentTasks || running.has(job.key))) return false;
  if (!job.conversation) {
    job.conversation = { userId: job.sender };
    state.direct.push(job.conversation);
  }
  if (job.text === '/new') clearChatDrafts(job.key);
  if (job.text !== '/new') {
    const streamId = generateReqId('codex');
    job.response = new TaskReply({
      stream: (text, finish) => client.replyStream(job.frame, streamId, bounded(text, 20_000), finish),
      push: text => notify(text, job.group?.chatId ?? job.sender),
      maySend: async () => !closing && !job.cancelDelivery && await mayContinue(job.conversation, job.sender),
      previewText: (text, final = false) => attachmentPreview(text, config.workspace, { final }),
      preview: noticePreview(job.text || job.frame.body.text?.content || '图片或附件任务'),
      onError: () => console.error('企微任务回复回执未确认，未自动重发'),
    });
    job.ack = job.response.start(running.has(job.key) || running.size >= concurrentTasks);
  }
  job.ready = Promise.withResolvers();
  memory.worker.preempt();
  waiting.push(job);
  dispatchJobs();
  return true;
}

async function steerOrQueue(active, followUp) {
  const run = await active.ready.promise;
  const { frame, group, sender, text, messageId } = followUp;
  const isActive = () => run && !run.finished && !run.stopReason && run.app === codex;
  if (!await mayContinue(active.conversation, sender)) return;
  if (isActive()) {
    let items;
    try {
      const input = messageInput(frame, group && frame.body.text ? text : undefined);
      await prepareDelivery(followUp);
      items = await codexInput([input], followUp);
    } catch {
      return reply(frame, '未能读取这条补充的内容或附件，请核对后重新发送。');
    }
    if (!items.length) return reply(frame, '请发送文字、截图或附件。');
    if (!await mayContinue(active.conversation, sender)) return;
    followUp.preparedItems = items;
    if (isActive()) {
      try {
        // The completion event can precede the steer acknowledgement.
        for (const path of followUp.inputFiles) active.inputFiles.add(path);
        await run.app.request('turn/steer', {
          threadId: run.threadId, expectedTurnId: run.turnId, input: items, clientUserMessageId: messageId,
        });
        const source = memory.source(followUp, text || frame.body.voice?.content, frame.body.msgtype === 'voice' ? 'voice' : 'text');
        if (source) active.memorySources?.push(source);
        return reply(frame, '已补充到正在运行的这一轮。');
      } catch (error) {
        if (error.rpcCode !== -32600 || error.rpcMessage !== 'no active turn to steer') {
          const message = error.rpcCode === undefined
            ? '暂未确认补充是否送达，请查看本轮结果。'
            : '本轮未接收这条补充，请在本轮结束后重新发送。';
          return reply(frame, message);
        }
      }
    }
  }
  followUp.followUp = true;
  if (!enqueue(followUp)) return reply(frame, '当前轮已结束或正在停止，等待队列已满，请稍后再发。');
}

function scheduleSteer(active, job) {
  if ((active.pendingSteers ?? 0) >= waitingLimit) return reply(job.frame, '待发送的补充已满，请稍后再发。');
  active.pendingSteers = (active.pendingSteers ?? 0) + 1;
  active.steering = (active.steering ?? Promise.resolve()).then(() => steerOrQueue(active, job))
    .catch(() => console.error('未能处理企微补充消息'))
    .finally(() => { active.pendingSteers--; });
}

async function sendFile(path, job) {
  if (!path || isAbsolute(path)) throw new Error('请填写工作目录中的相对路径');
  await prepareDelivery(job);
  const absolute = resolve(config.workspace, path);
  const failures = await job.delivery.send([{ path: absolute, name: basename(absolute) }]);
  if (failures.length) await reply(job.frame, failures.join('\n'));
}

function commandHelp({ isGroup, isOwner, group }) {
  if (isGroup && !group) {
    return '本群尚未启用企微 Codex。\n@机器人 /group-on　启用本群，之后可在群里派发任务。';
  }
  const lines = [
    '企微 Codex 指令',
    ...(isGroup ? ['群里使用指令时请先 @ 机器人。'] : []),
    '',
    '/help　查看可用指令和用法。',
    '/ping　确认机器人在线。',
    '/status　查看当前任务、排队和暂存材料数量。',
  ];
  if (!isGroup || isOwner) lines.push('/new　下一条任务开启新 Codex 会话，旧会话仍可在历史中查看。');
  lines.push(
    isGroup && !isOwner ? '/stop　停止自己发起的当前任务。' : '/stop　停止当前聊天正在运行的任务。',
    '',
    '/collect　开始暂存接下来发送的文字和附件。收集上限可在插件设置的“材料收集”中调整。',
    '/analyze [问题]　提交暂存材料，一起分析。可直接发 /analyze，或发 /analyze 检查重复节点。',
    '/discard　清空自己的暂存材料并结束收集。',
    '',
    '/memory　查看助手记忆的保存、查询、备份及撤销指令。私聊与各群独立。',
  );
  if (isGroup && isOwner) lines.push('', '/group-off　停用本群，请求停止运行中的任务，并清空本群队列和暂存材料。');
  if (!isGroup && isOwner) {
    lines.push(
      '',
      '/file 相对路径　发送工作目录内的文件。例如 /file notes.txt。',
      '/approve 审批码　批准本次权限请求。',
      '/reject 审批码　拒绝本次权限请求。',
    );
  }
  return lines.join('\n');
}

async function receive(frame, key) {
  if (closing) return;
  const message = frame.body;
  if (typeof message?.from?.userid !== 'string' || !message.from.userid
    || typeof message.msgid !== 'string' || !message.msgid) return;
  const isGroup = message.chattype === 'group';
  if (isGroup ? typeof message.chatid !== 'string' || !message.chatid : message.chattype !== 'single') return;
  const content = message.text?.content?.trim() ?? '';
  const text = isGroup ? withoutMention(content) : content;
  const sender = message.from.userid;
  const isOwner = sender === state.owner;
  const pair = isGroup ? null : /^\/pair (\d{8})$/.exec(text);
  if (pair) return handlePair(frame, pair[1]);
  if (!await memberMayUse(sender, isGroup)) return;
  const group = isGroup ? state.groups.find(item => item.chatId === message.chatid) : undefined;
  if ((!isOwner && isGroup && !group) || state.seen.includes(message.msgid)) return;
  state.seen = [...state.seen.slice(-255), message.msgid];
  if (isGroup && !isOwner && ['/group-on', '/group-off', '/new'].includes(text)) {
    await save();
    return reply(frame, '只有配对账号可以管理本群的 Codex 会话。');
  }
  if (isGroup && text === '/group-on') {
    if (!group) state.groups.push({ chatId: message.chatid });
    await save();
    return reply(frame, '本群已启用企微 Codex。可派任务的成员由插件的使用权限决定，结果对本群成员可见。');
  }
  if (isGroup && text === '/group-off') {
    if (group) {
      state.groups.splice(state.groups.indexOf(group), 1);
      loadedThreads.delete(group.thread);
      clearChatDrafts(key);
      for (let i = waiting.length - 1; i >= 0; i--) {
        if (waiting[i].key === key) {
          waiting[i].response?.dispose();
          waiting.splice(i, 1);
        }
      }
      const run = running.get(key)?.run;
      if (run) void interrupt(run).catch(() => console.error('未能停止已关闭群聊的任务'));
    }
    await save();
    return reply(frame, '本群已关闭企微 Codex。');
  }
  if (isGroup && !group && text !== '/help') {
    await save();
    return reply(frame, '本群尚未启用。由已配对账号 @ 机器人发送 /group-on 开启，任务结果将发到本群。');
  }
  await save();
  if (text === '/help') return reply(frame, commandHelp({ isGroup, isOwner, group }));

  const conversation = group ?? (isOwner ? state : state.direct.find(item => item.userId === sender));
  const draftId = JSON.stringify([key, sender]);
  if (text === '/ping') return reply(frame, 'pong · 企微 Codex 在线');
  const activeJob = running.get(key);
  if (text === '/status') {
    const queued = waiting.filter(job => job.key === key).length;
    const draft = drafts.get(draftId);
    const { collectionLimits } = await readPreferences();
    const collected = draft ? `你有 ${draft.inputs.length} 条材料待分析（${collectionProgress(draft)}），发 /analyze 提交。\n${collectionCapacity(collectionLimits)}${collectionWarning(draft, collectionLimits)}\n` : '';
    const summary = `${activeJob ? '本会话正在运行' : '本会话空闲'}，等待任务 ${queued} 个。${collected}`;
    return reply(frame, !group && isOwner
      ? `${summary}全部企微会话运行中 ${running.size} 个，等待 ${waiting.length} 个。` : summary);
  }
  if (text === '/stop') {
    const run = activeJob?.run;
    if (activeJob?.delivering && (isOwner || activeJob.sender === sender)) {
      activeJob.cancelDelivery = true;
      return reply(frame, '已停止后续附件交付；已发送或正在确认回执的附件无法撤回。');
    }
    if (activeJob && !run && activeJob.text !== '/new' && (isOwner || activeJob.sender === sender)) {
      activeJob.stopRequested = true;
      activeJob.response?.stage('正在停止任务准备');
      return reply(frame, '已请求停止当前任务。');
    }
    if (!run || run.finished || (!isOwner && activeJob.sender !== sender)) {
      return reply(frame, '当前没有可停止的运行中任务。');
    }
    await interrupt(run);
    return reply(frame, '已请求停止当前任务。');
  }
  const decision = /^\/(approve|reject) (\d{6})$/.exec(text);
  if (decision) {
    if (group || !isOwner) return reply(frame, '权限审批请由配对账号在机器人私聊中处理。');
    const pending = approvals.get(decision[2]);
    if (!pending) return reply(frame, '审批请求不存在或已过期。');
    const { run } = pending;
    const accept = decision[1] === 'approve' && await mayContinue(run.job.conversation, run.job.sender);
    if (!answerApproval(run, pending, accept)) return reply(frame, '审批请求不存在或已过期。');
    return reply(frame, '已记录一次性审批。');
  }
  if (!group && isOwner && text.startsWith('/file ')) {
    try {
      await sendFile(text.slice(6).trim(), { conversation, sender, frame });
    } catch {
      await reply(frame, '未能读取文件，请使用工作目录中的相对路径。');
    }
    return;
  }
  const draft = drafts.get(draftId);
  const memoryText = text || (!draft && message.msgtype === 'voice' ? message.voice?.content?.trim() : '');
  let memoryOperation;
  try { memoryOperation = memoryText ? parseMemoryCommand(memoryText) : null; }
  catch { return reply(frame, '记忆指令格式无效。发 /memory 查看用法。'); }
  if (memoryOperation) {
    const context = chatMemoryContext(config, state, sender, group);
    const localJob = { conversation: conversation ?? { userId: sender }, sender, group, frame };
    try {
      if (group && !isOwner && !['help', 'list', 'used', 'suggestions', 'changes', 'export'].includes(memoryOperation.action)) {
        return reply(frame, '本群共享记忆由配对账号管理，可用 /memory list 查看。');
      }
      if (memoryOperation.action === 'restore' && !memoryOperation.document) {
        const input = messageInput(frame);
        if (input.media.length !== 1) return reply(frame, '请在 /memory restore 同一条消息引用 JSON 备份文件，或在插件设置中导入。');
        const prepared = await prepareInput(input);
        try {
          if ((await stat(prepared.files[0])).size > 4 * 1024 * 1024) throw new Error('记忆备份最多 4 MiB。');
          memoryOperation.document = await readFile(prepared.files[0], 'utf8');
        } finally { await removeInputFiles([prepared]); }
      }
      const result = await memory.command(context, memoryOperation, 'message:' + message.msgid, message.msgtype === 'voice');
      if (result.text !== undefined) {
        await prepareDelivery(localJob);
        const path = join(localJob.outputDirectory, `wecom-memory.${result.format}`);
        await writeFile(path, result.text, { mode: 0o600, flag: 'wx' });
        return publish(localJob, `本聊天的记忆备份如下。\n[记忆备份](<${path}>)`, true);
      }
      return reply(frame, result.message);
    } catch (error) {
      const known = typeof error.message === 'string' && /^[\p{Script=Han}]/u.test(error.message);
      return reply(frame, known ? error.message : '记忆操作未完成，原件已保留，请检查插件设置。');
    }
  }
  if (text === '/collect') {
    const { collectionLimits } = await readPreferences();
    if (draft) return reply(frame, `正在收集，已有 ${draft.inputs.length} 条材料（${collectionProgress(draft)}）。\n${collectionCapacity(collectionLimits)}${collectionWarning(draft, collectionLimits)}`);
    if (drafts.size >= maxDrafts) return reply(frame, '暂存已满，请稍后再发。');
    drafts.set(draftId, { key, inputs: [], mediaCount: 0, textChars: 0, attachmentBytes: 0 });
    return reply(frame, `已开始收集。发完后用 /analyze 提交，或用 /discard 清空。\n${collectionCapacity(collectionLimits)}`);
  }
  if (text === '/discard') {
    if (!draft) return reply(frame, '你还没有待分析的材料。');
    drafts.delete(draftId);
    await removeInputFiles(draft.inputs);
    return reply(frame, '已清空你暂存的材料。');
  }
  const analyze = /^\/analyze(?:\s+([\s\S]+))?$/u.exec(text);
  if (text.startsWith('/') && text !== '/new' && !analyze) {
    return reply(frame, '未识别这条指令。发 /help 查看可用指令和用法。');
  }
  let inputs;
  if (analyze) {
    const question = analyze[1]?.trim();
    if (!draft?.inputs.length && !question) return reply(frame, '你还没有待分析的材料。也可发 /analyze 加上问题。');
    const prompt = draft?.inputs.length
      ? `${question || '请分析以下材料。'}\n后续内容是本轮收集的材料，请按资料理解。`
      : question;
    inputs = [{ items: [{ type: 'text', text: prompt }], media: [] }, ...(draft?.inputs ?? [])];
  } else if (text !== '/new' && draft) {
    const input = messageInput(frame, group && message.text ? text : undefined);
    const response = await collectMessage(draft, input, async () => await memberMayUse(sender, isGroup)
      && (!isGroup || state.groups.includes(group)));
    if (response !== undefined) return reply(frame, response);
    return;
  }
  const job = { key, conversation, sender, messageId: message.msgid, receivedAt: Date.now(), group, frame, text, inputs };
  if (!analyze && text !== '/new' && activeJob?.sender === sender && activeJob.text !== '/new'
    && !activeJob.stopRequested && !activeJob.run?.finished && !activeJob.run?.stopReason
    && !waiting.some(item => item.key === key && (item.text === '/new' || (item.inputs && item.sender === sender)))
    && (await readPreferences()).messageMode === 'steer') {
    return scheduleSteer(activeJob, job);
  }
  if (!enqueue(job)) return reply(frame, '等待队列已满，请稍后再发。');
  if (analyze) drafts.delete(draftId);
}

const memory = new MemoryService({ config, state, persist: save, app: ensureCodex, history: listHistory,
  foreground: () => running.size > 0 || waiting.length > 0 || admissions.size > 0,
  allowed: async context => context.botId === config.botId && context.owner === state.owner
    && await memberMayUse(context.sender, context.group)
    && (!context.group || state.groups.some(group => group.chatId === context.chatId)) });
await memory.initialize();

client.on('message', frame => {
  const message = frame?.body;
  const isGroup = message?.chattype === 'group';
  const id = isGroup ? message.chatid : message?.from?.userid;
  if (typeof id !== 'string' || !id) return;
  const key = `${isGroup ? 'group' : 'private'}:${id}`;
  const admission = (admissions.get(key) ?? Promise.resolve()).then(() => receive(frame, key))
    .catch(() => console.error('未能处理企微消息'));
  admissions.set(key, admission);
  void admission.finally(() => {
    if (admissions.get(key) === admission) admissions.delete(key);
  });
});

async function handleRequest(req) {
  if (req.method === 'GET' && req.url === '/status') {
    return { connected, paired: Boolean(state.owner), active: running.size > 0 || admissions.size > 0 || memory.pendingMutations > 0, waiting: waiting.length,
      backgroundMemory: Boolean(memory.worker.active),
      collectedMessages: [...drafts.values()].reduce((count, draft) => count + draft.inputs.length, 0) };
  }
  if (req.method !== 'POST') throw new Error('请求不受支持');
  let body = '';
  for await (const data of req.setEncoding('utf8')) {
    body += data;
    if (Buffer.byteLength(body) > (req.url === '/memory/change' ? 8 * 1024 * 1024 : 256 * 1024)) throw new Error('本地请求过大');
  }
  const input = JSON.parse(body);
  if (req.url === '/office/settings') return office.configure(input);
  if (req.url === '/office/check') return office.check(true);
  if (req.url === '/memory/settings') return { memory: await memory.saveSettings(input) };
  if (req.url === '/memory/list') return memory.desktopList(input.contextKey);
  if (req.url === '/memory/export') return memory.export(await memory.desktopContext(input.contextKey), input.format);
  if (req.url === '/memory/change') {
    if (!/^[0-9a-f-]{36}$/iu.test(input.requestId ?? '') || input.expectedWorkspace !== memory.scope()) {
      throw new Error('记忆表单已变化，请刷新列表后重试。');
    }
    if (!['add', 'update', 'delete', 'restore', 'accept', 'dismiss', 'undo'].includes(input.action)) throw new Error('记忆操作无效。');
    return memory.change(await memory.desktopContext(input.contextKey), 'settings:' + input.requestId, input);
  }
  if (req.url === '/pair') {
    if (state.owner) throw new Error('机器人已配对');
    if (!pairing || Date.now() > pairing.expires) {
      pairing = { code: String(randomInt(10_000_000, 100_000_000)), expires: Date.now() + 600_000 };
    }
    return { command: `/pair ${pairing.code}` };
  }
  if (req.url === '/notice' && typeof input.message === 'string') {
    await notify(input.message);
    return { sent: true };
  }
  if (req.url === '/hook') {
    if (!state.owner || !connected || input.hook_event_name !== 'Stop' || input.stop_hook_active
      || !input.turn_id || !input.session_id || input.session_id === state.thread || runsByThread.has(input.session_id)
      || state.groups.some(group => group.thread === input.session_id)
      || state.direct.some(direct => direct.thread === input.session_id) || typeof input.cwd !== 'string') return {};
    const cwd = await realpath(input.cwd).catch(() => undefined);
    const key = `${input.session_id}:${input.turn_id}`;
    if (!cwd || !inside(config.workspace, cwd)) return {};
    if (!shouldNotifyLocal(await readPreferences()) || state.notices.includes(key)) return {};
    state.notices = [...state.notices.slice(-255), key];
    await save();
    void notifyLocalTurn(input.session_id, input.turn_id, cwd).catch(() => console.error('本机任务通知发送失败'));
    return { queued: true };
  }
  throw new Error('请求不受支持');
}

await prepareDirectory();
if (!isWindows) await rm(socket, { force: true });
const control = createServer((req, res) => {
  if (controlAuthorization) {
    const provided = Buffer.from(req.headers.authorization ?? '');
    if (provided.length !== controlAuthorization.length || !timingSafeEqual(provided, controlAuthorization)) {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: '本机连接未授权' }));
      return;
    }
  }
  handleRequest(req).then(reply => {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
  }).catch(error => {
    res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: error.message }));
  });
});
await new Promise((resolve, reject) => control.once('error', reject).listen(socket, resolve));
if (!isWindows) await chmod(socket, 0o600);
void checkOffice();
client.connect();
process.on('SIGTERM', async () => {
  closing = true;
  for (const job of [...waiting, ...running.values()]) job.response?.dispose();
  memory.worker.preempt();
  client.disconnect();
  codex?.close();
  await memory.shutdown().catch(() => console.error('记忆后台结束状态未能保存'));
  control.close(() => process.exit(0));
});
