import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MemoryStore, workspaceKey } from '../wecom-codex/runtime/memory.mjs';
import { chatMemoryContext, MemoryService } from '../wecom-codex/runtime/memory-service.mjs';
import { MemoryWorker } from '../wecom-codex/runtime/memory-worker.mjs';
import { extractMemory, memoryConnection } from '../wecom-codex/runtime/memory-extractor.mjs';

const quote = '以后解释代码先举例，再说明原理。';
const candidate = (value = {}) => ({ action: 'add', id: '', text: '解释代码先举例，再说明原理', tags: ['表达'],
  category: 'preference', scope: 'global', messageId: 'source', quote, ...value });

async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'wecom-memory-worker-'));
  const store = new MemoryStore(join(root, 'memory'));
  const context = chatMemoryContext({ botId: 'synthetic' }, { owner: 'paired' }, 'paired', options.group ? { chatId: 'synthetic-group' } : undefined);
  const state = { memoryJobs: [] };
  const settings = { enabled: true, autoMemory: true, model: 'synthetic' };
  let calls = 0;
  const worker = new MemoryWorker({ state, persist: async () => {}, store, settings: () => settings,
    foreground: () => false, allowed: async () => true, executable: '', connection: async () => ({}),
    extract: async () => { calls++; return [candidate()]; }, ...options, state, store });
  t.after(async () => { await worker.cancel(); await rm(root, { recursive: true, force: true }); });
  const job = { messageId: 'turn-one', memoryContext: context, memoryRevision: 0, memoryScope: workspaceKey(root),
    memorySources: [{ id: 'source', text: quote, kind: 'text', taskId: 'turn-one', receivedAt: Date.now() }] };
  return { root, store, context, state, settings, worker, job, calls: () => calls };
}

test('private members, groups and robots have separate stable memory identities', () => {
  const config = { botId: 'bot-a' }; const state = { owner: 'owner' };
  const keys = [chatMemoryContext(config, state, 'owner'), chatMemoryContext(config, state, 'member'),
    chatMemoryContext(config, state, 'owner', { chatId: 'group-a' }),
    chatMemoryContext(config, state, 'owner', { chatId: 'group-b' }), chatMemoryContext({ botId: 'bot-b' }, state, 'owner')];
  assert.equal(new Set(keys.map(context => context.key)).size, 5);
  assert.equal(chatMemoryContext(config, state, 'member', { chatId: 'group-a' }).key, keys[2].key);
});

test('shutdown waits for manual memory writes and rejects new mutations', async () => {
  const service = new MemoryService({});
  service.worker = { cancel: async () => {} };
  const released = Promise.withResolvers();
  const writing = service.serialize(() => released.promise);
  assert.equal(service.pendingMutations, 1);
  let closed = false;
  const close = service.shutdown().then(() => { closed = true; });
  await Promise.resolve();
  assert.equal(closed, false);
  await assert.rejects(service.serialize(async () => {}), /正在更新/u);
  released.resolve(); await writing; await close;
  assert.equal(service.pendingMutations, 0); assert.equal(closed, true);
});

test('background memory is opt-in, durable and does not repeat inference after saving', async t => {
  const f = await fixture(t);
  f.settings.autoMemory = false;
  await f.worker.enqueue(f.job); assert.equal(f.state.memoryJobs.length, 0);
  f.settings.autoMemory = true;
  await f.worker.enqueue(f.job); await f.worker.drain();
  assert.equal(f.calls(), 1);
  assert.equal((await f.store.read(f.context.key)).entries[0].origin, 'auto');
  await f.worker.enqueue(f.job); await f.worker.drain(); assert.equal(f.calls(), 1);
});

test('group learning only suggests project facts, and never saves personal preferences', async t => {
  const groupQuote = '这个项目采用 PostgreSQL 数据库。';
  const f = await fixture(t, { group: true, extract: async () => [candidate({ text: '项目采用 PostgreSQL', category: 'fact',
    scope: 'workspace', quote: groupQuote })] });
  f.job.memorySources[0].text = groupQuote;
  await f.worker.enqueue(f.job); await f.worker.drain();
  const document = await f.store.read(f.context.key);
  assert.equal(document.entries.length, 0); assert.equal(document.suggestions.length, 1);
  await f.store.change(f.context.key, 'owner-accept', { action: 'accept', id: document.suggestions[0].id, contextScope: f.job.memoryScope });
  assert.equal((await f.store.read(f.context.key)).entries[0].origin, 'manual');
  const input = { id: 'group-preference', group: true, revision: (await f.store.read(f.context.key)).revision,
    scope: f.job.memoryScope, entries: [], sources: [{ id: 'source', text: quote, kind: 'text', receivedAt: Date.now() + 1 }] };
  assert.equal((await f.store.applyBatch(f.context.key, input, [candidate()])).saved, 0);
  assert.equal((await f.store.read(f.context.key)).entries.length, 1);
});

test('foreground work cancels a slow extractor and no late memory commit occurs', async t => {
  const entered = Promise.withResolvers();
  const f = await fixture(t, { extract: ({ signal }) => new Promise((resolve, reject) => {
    entered.resolve(); signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) });
  await f.worker.enqueue(f.job);
  const pending = f.worker.drain(); await entered.promise;
  f.worker.preempt(); await pending;
  assert.equal((await f.store.read(f.context.key)).entries.length, 0);
  assert.equal(f.state.memoryJobs[0].status, 'cancelled');
});

test('manual edits invalidate old extraction and revoked contexts never invoke the model', async t => {
  const entered = Promise.withResolvers(); const answer = Promise.withResolvers();
  const f = await fixture(t, { extract: () => { entered.resolve(); return answer.promise; } });
  await f.worker.enqueue(f.job); const pending = f.worker.drain(); await entered.promise;
  await f.store.change(f.context.key, 'manual', { action: 'add', text: '手动记录' });
  answer.resolve([candidate()]); await pending;
  assert.equal(f.state.memoryJobs[0].status, 'stale');
  assert.equal((await f.store.read(f.context.key)).entries.length, 1);
  const denied = await fixture(t, { allowed: async () => false });
  await denied.worker.enqueue(denied.job); await denied.worker.drain();
  assert.equal(denied.calls(), 0); assert.equal(denied.state.memoryJobs[0].status, 'cancelled');
});

test('restart does not resubmit unknown inference and prepared commits remain idempotent', async t => {
  const f = await fixture(t);
  await f.worker.enqueue(f.job);
  const job = f.state.memoryJobs[0];
  job.status = 'running';
  const recovered = new MemoryWorker({ ...f.worker, state: f.state, settings: () => f.settings });
  t.after(() => recovered.cancel());
  await recovered.drain(); assert.equal(job.status, 'unknown'); assert.equal(f.calls(), 0);
  const prepared = await fixture(t);
  await prepared.worker.enqueue(prepared.job);
  const accepted = prepared.state.memoryJobs[0];
  await prepared.store.applyBatch(prepared.context.key, accepted.batch, [candidate()]);
  accepted.status = 'prepared'; accepted.candidates = [candidate()];
  const resumed = new MemoryWorker({ ...prepared.worker, state: prepared.state, settings: () => prepared.settings });
  t.after(() => resumed.cancel());
  await resumed.drain();
  assert.equal(accepted.status, 'completed'); assert.equal(prepared.calls(), 0);
  assert.equal((await prepared.store.read(prepared.context.key)).entries.length, 1);
});

test('extractor reuses provider routing without putting credentials in command arguments', async t => {
  const root = await mkdtemp(join(tmpdir(), 'wecom-extractor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, 'codex.cjs'); const capture = join(root, 'capture.json');
  await writeFile(executable, `const fs=require('node:fs');let value='';process.stdin.on('data',x=>value+=x);process.stdin.on('end',()=>{
    const data=JSON.parse(value);fs.writeFileSync(${JSON.stringify(capture)},JSON.stringify({args:process.argv,env:{routed:process.env.WECOM_MEMORY_HEADER_0,private:process.env.WECOM_EXTRACTOR_PRIVATE},input:data}));
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({candidates:[]})}}));});`);
  const connection = { model_provider: 'custom', model_providers: { custom: {
    name: 'synthetic', base_url: 'http://127.0.0.1:8765/v1', http_headers: { Authorization: 'synthetic-private-header' } } } };
  const route = memoryConnection(connection);
  assert.doesNotMatch(route.args.join(' '), /synthetic-private-header/u);
  const before = process.env.WECOM_EXTRACTOR_PRIVATE;
  process.env.WECOM_EXTRACTOR_PRIVATE = 'must-not-inherit';
  t.after(() => { if (before === undefined) delete process.env.WECOM_EXTRACTOR_PRIVATE; else process.env.WECOM_EXTRACTOR_PRIVATE = before; });
  assert.deepEqual(await extractMemory({ executable, model: 'synthetic', batch: { group: true, sources: [], entries: [] },
    signal: new AbortController().signal, connection }), []);
  const called = JSON.parse(await readFile(capture));
  assert.equal(called.env.routed, 'synthetic-private-header'); assert.equal(called.env.private, undefined);
  assert.ok(called.args.includes('--ignore-user-config') && called.args.includes('--ignore-rules'));
  assert.ok(called.args.includes('features.shell_tool=false'));
  assert.match(called.input.instructions, /本批来自企微群聊/u);
});
