import assert from 'node:assert/strict';
import test from 'node:test';
import { attachmentPreview } from '../wecom-codex/runtime/media.mjs';
import { elapsedText, TaskReply } from '../wecom-codex/runtime/task-reply.mjs';

function fixture(t, overrides = {}) {
  let time = 0;
  const events = [];
  const errors = [];
  const response = new TaskReply({
    stream: async (text, finish) => { events.push({ kind: 'stream', text, finish }); },
    push: async text => { events.push({ kind: 'push', text }); },
    maySend: async () => true, preview: '总结这份报告', summarize: text => text,
    now: () => time, onError: error => errors.push(error), ...overrides,
  });
  t.after(() => response.dispose());
  return { response, events, errors, at: value => { time = value; } };
}

test('queued and running time are separate; one stream ends with the answer and duration', async t => {
  const f = fixture(t);
  await f.response.start(true);
  assert.equal(f.events[0].finish, false);
  assert.match(f.events[0].text, /等待本会话前序任务/u);
  f.at(25_000); f.response.activate();
  f.response.event('item/started', { item: { type: 'webSearch', query: 'not exposed' } });
  await f.response.refresh();
  assert.match(f.events.at(-1).text, /正在查询资料\n已处理 不足 1 秒/u);
  f.at(88_000); await f.response.finish('报告已完成');
  assert.deepEqual(f.events.at(-1), { kind: 'stream', finish: true,
    text: '<think>· 正在查询资料\n\n本轮已结束</think>\n\n报告已完成\n\n⏱ 耗时：1 分 3 秒（另排队 25 秒）' });
  await f.response.finish('重复完成'); await f.response.refresh();
  assert.equal(f.events.filter(event => event.finish).length, 1);
});

test('only public commentary and fixed tool stages are exposed; refreshes are throttled', async t => {
  const f = fixture(t); await f.response.start(false); f.response.activate();
  f.response.event('item/reasoning/textDelta', { delta: 'hidden reasoning' });
  f.response.event('item/commandExecution/outputDelta', { delta: 'raw secret output' });
  f.response.event('item/started', { item: { type: 'commandExecution', command: 'private command' } });
  f.at(3000); await f.response.refresh();
  assert.match(f.events.at(-1).text, /正在执行操作/u);
  f.response.event('item/completed', { item: { id: 'comment-1', type: 'agentMessage', text: '已定位到问题，正在验证修复。', phase: 'commentary' } });
  for (let i = 0; i < 50; i++) await f.response.refresh();
  assert.equal(f.events.length, 2);
  f.at(6000); await f.response.refresh();
  assert.match(f.events.at(-1).text, /已定位到问题/u);
  f.at(26_000); await f.response.refresh();
  assert.equal(f.events.length, 4);
  assert.doesNotMatch(JSON.stringify(f.events), /hidden reasoning|raw secret|private command|final text/u);
});

test('stream expiry closes the bubble without stopping work, then sends low frequency contextual updates', async t => {
  const f = fixture(t); await f.response.start(false); f.response.activate();
  f.at(300_000); await f.response.refresh();
  assert.equal(f.events.at(-1).finish, true);
  assert.match(f.events.at(-1).text, /任务仍在进行/u);
  f.at(330_000); await f.response.refresh(); assert.equal(f.events.length, 2);
  f.at(360_000); await f.response.refresh();
  assert.equal(f.events.at(-1).kind, 'push'); assert.match(f.events.at(-1).text, /^> 本轮任务：总结这份报告/u);
  f.at(410_000); await f.response.finish('最终结果');
  assert.equal(f.events.at(-1).kind, 'push'); assert.match(f.events.at(-1).text, /最终结果\n\n⏱ 耗时：6 分 50 秒/u);
});

test('a missed timer never sends a final reply into an expired stream', async t => {
  const f = fixture(t); await f.response.start(false); f.response.activate();
  f.at(370_000); await f.response.finish('结果');
  assert.equal(f.events.at(-1).kind, 'push');
});

test('revocation or disposal prevents queued progress and final deliveries', async t => {
  let allowed = true;
  const f = fixture(t, { maySend: async () => allowed }); await f.response.start(false);
  allowed = false; f.at(30_000); await f.response.refresh(); await f.response.finish('秘密结果');
  assert.equal(f.events.length, 1);
  const other = fixture(t); await other.response.start(false); other.response.dispose();
  await other.response.finish('停止后结果'); assert.equal(other.events.length, 1);
});

test('uncertain final receipts are not retried or resent proactively', async t => {
  const attempted = [];
  const f = fixture(t, { stream: async (text, finish) => { attempted.push({ text, finish }); if (finish) throw Error('unknown'); } });
  await f.response.start(false); await f.response.finish('结果'); await f.response.finish('结果'); await f.response.refresh();
  assert.equal(attempted.filter(event => event.finish).length, 1);
  assert.equal(f.errors.length, 1); assert.equal(f.events.length, 0);
});

test('slow sends serialize with final delivery and coalesce heartbeat work', async t => {
  let release; const entered = [];
  const f = fixture(t, { stream: async (text, finish) => { entered.push({ text, finish });
    if (!finish) await new Promise(resolve => { release = resolve; }); } });
  const starting = f.response.start(false); await Promise.resolve(); await Promise.resolve();
  f.at(50_000); const refreshing = f.response.refresh(); const finishing = f.response.finish('结果');
  release(); await starting; await refreshing; await finishing;
  assert.equal(entered.length, 2); assert.equal(entered[1].finish, true);
});

test('duration formatting covers short tasks and hours without rounded progress', () => {
  assert.equal(elapsedText(5), '不足 1 秒');
  assert.equal(elapsedText(59_999), '59 秒');
  assert.equal(elapsedText(3_661_000), '1 小时 1 分 1 秒');
});

test('a progress failure stops refresh attempts but still delivers the distinct final result once', async t => {
  let calls = 0;
  const f = fixture(t, { stream: async () => { calls++; throw Error('unknown receipt'); } });
  await f.response.start(false); f.response.activate();
  f.at(30_000); await f.response.refresh(); await f.response.refresh();
  await f.response.finish('最终结果'); await f.response.finish('重复结果');
  assert.equal(calls, 1); assert.equal(f.events.length, 1);
  assert.equal(f.events[0].kind, 'push'); assert.match(f.events[0].text, /最终结果/u);
});

test('long result bodies reserve room for the duration; disposal during permission lookup stops a send', async t => {
  const f = fixture(t, { limit: text => text.slice(0, 32) });
  await f.response.start(false); await f.response.finish('x'.repeat(500));
  assert.equal(f.events.at(-1).text, 'x'.repeat(32) + '\n\n⏱ 耗时：不足 1 秒');
  let release;
  const other = fixture(t, { maySend: () => new Promise(resolve => { release = resolve; }) });
  const started = other.response.start(false); await Promise.resolve();
  other.response.dispose(); release(true); await started;
  assert.equal(other.events.length, 0);
});

test('public summary and final text stream in separate lanes; completed snapshots replace deltas', async t => {
  const f = fixture(t); await f.response.start(false); f.response.activate(); f.response.bind('thread-a', 'turn-a');
  const event = (method, fields) => f.response.event(method, { threadId: 'thread-a', turnId: 'turn-a', ...fields });
  event('item/reasoning/textDelta', { itemId: 'r', delta: 'RAW_REASONING_SENTINEL' });
  event('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: '已核对公开资料。' });
  event('item/started', { item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '' } });
  event('item/agentMessage/delta', { itemId: 'answer', delta: '首先说明' });
  f.at(300); await f.response.refresh();
  assert.match(f.events.at(-1).text, /^<think>已核对公开资料。[\s\S]*?<\/think>\n\n首先说明$/u);
  event('item/agentMessage/delta', { itemId: 'answer', delta: '增量草稿' });
  event('item/completed', { item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: '最终校订答案' } });
  f.at(600); await f.response.refresh();
  assert.match(f.events.at(-1).text, /最终校订答案$/u); assert.doesNotMatch(f.events.at(-1).text, /增量草稿/u);
  event('item/agentMessage/delta', { itemId: 'answer', delta: 'LATE_DELTA' });
  await f.response.finish('最终校订答案');
  assert.equal((f.events.at(-1).text.match(/最终校订答案/gu) ?? []).length, 1);
  assert.doesNotMatch(JSON.stringify(f.events), /RAW_REASONING_SENTINEL|LATE_DELTA/u);
});

test('unclassified items never enter the body and old turn or other thread events are ignored', async t => {
  const f = fixture(t); await f.response.start(false); f.response.bind('thread-a', 'turn-a');
  f.response.event('item/started', { item: { id: 'unknown', type: 'agentMessage', text: '' } });
  f.response.event('item/agentMessage/delta', { itemId: 'unknown', delta: 'UNCLASSIFIED' });
  f.response.event('item/reasoning/summaryTextDelta', { threadId: 'other-thread', turnId: 'turn-a', itemId: 'r', summaryIndex: 0, delta: 'OTHER_THREAD' });
  f.response.event('item/reasoning/summaryTextDelta', { threadId: 'thread-a', turnId: 'old-turn', itemId: 'r', summaryIndex: 0, delta: 'OLD_TURN' });
  f.at(30_000); await f.response.refresh();
  assert.doesNotMatch(JSON.stringify(f.events), /UNCLASSIFIED|OTHER_THREAD|OLD_TURN/u);
  f.response.event('item/completed', { item: { id: 'unknown', type: 'agentMessage', phase: 'commentary', text: '现在确认这是公开进度。' } });
  f.at(31_000); await f.response.refresh();
  assert.match(f.events.at(-1).text, /^<think>现在确认这是公开进度。/u);
  assert.ok(!f.events.at(-1).text.includes('</think>'));
});

test('slow stream acknowledgements coalesce many deltas into the latest body, with final always last', async t => {
  let release, active = 0, maximum = 0;
  const frames = [];
  const f = fixture(t, { stream: async (text, finish) => {
    active++; maximum = Math.max(maximum, active); frames.push({ text, finish });
    if (frames.length === 2) await new Promise(resolve => { release = resolve; });
    active--;
  } });
  await f.response.start(false);
  f.response.event('item/started', { item: { id: 'a', type: 'agentMessage', phase: 'final_answer' } });
  f.response.event('item/agentMessage/delta', { itemId: 'a', delta: '正文：' });
  f.at(300); const refreshing = f.response.refresh(); await new Promise(setImmediate);
  for (let i = 0; i < 100; i++) {
    f.response.event('item/agentMessage/delta', { itemId: 'a', delta: '字' });
    void f.response.refresh();
  }
  assert.equal(frames.length, 2); release(); await refreshing;
  f.at(600); await f.response.refresh();
  assert.ok(frames.at(-1).text.endsWith('正文：' + '字'.repeat(100)));
  const final = f.response.finish('权威最终答案');
  f.response.event('item/agentMessage/delta', { itemId: 'a', delta: 'FINISHED_SENTINEL' });
  await f.response.refresh(); await final;
  assert.equal(maximum, 1); assert.equal(frames.length, 4); assert.equal(frames.at(-1).finish, true);
  assert.doesNotMatch(JSON.stringify(frames), /FINISHED_SENTINEL/u);
});

test('stop discards unfinished answer text, while a short plain reply needs no empty process card', async t => {
  const f = fixture(t); await f.response.start(false);
  f.response.event('item/started', { item: { id: 'a', type: 'agentMessage', phase: 'final_answer' } });
  f.response.event('item/agentMessage/delta', { itemId: 'a', delta: '未完成草稿' });
  await f.response.finish('任务已停止。');
  assert.doesNotMatch(f.events.at(-1).text, /未完成草稿|<think>/u);
  const short = fixture(t); await short.response.start(false); await short.response.finish('你好');
  assert.equal(short.events.at(-1).text, '你好\n\n⏱ 耗时：不足 1 秒');
});

test('window expiry closes the native frame without declaring the task finished or exposing tags in pushes', async t => {
  const f = fixture(t); await f.response.start(false); f.response.activate(); f.response.stage('正在验证结果');
  f.at(300_000); await f.response.refresh();
  assert.match(f.events.at(-1).text, /<\/think>/u);
  assert.doesNotMatch(f.events.at(-1).text, /本轮已结束/u);
  f.at(360_000); await f.response.refresh(); await f.response.finish('长任务完成');
  assert.doesNotMatch(f.events.filter(event => event.kind === 'push').map(event => event.text).join(''), /<\/?think>/u);
});

test('only an explicit expired-stream rejection may switch the unsent final to proactive delivery', async t => {
  let attempts = 0;
  const f = fixture(t, { stream: async (_text, finish) => { if (finish) { attempts++; throw { errcode: 846608 }; } } });
  await f.response.start(false); await f.response.finish('完整结果'); await f.response.finish('重复结果');
  assert.equal(attempts, 1); assert.equal(f.events.length, 1); assert.equal(f.events[0].kind, 'push');
  const denied = fixture(t, { stream: async (_text, finish) => { if (finish) throw { errcode: 999999 }; } });
  await denied.response.start(false); await denied.response.finish('未确认结果');
  assert.equal(denied.events.length, 0); assert.equal(denied.errors.length, 1);
});

test('native and detached final frames cannot expose an unfinished local link target', async t => {
  for (const time of [1000, 370000]) {
    const f = fixture(t, { previewText: (text, final = false) => attachmentPreview(text, '/tmp', { final }) });
    await f.response.start(false); f.at(time);
    await f.response.finish('报告：[下载报告](/tmp/private-artifact/report.txt');
    const text = f.events.at(-1).text;
    assert.doesNotMatch(text, /private-artifact/u); assert.match(text, /链接未完整/u);
    assert.ok(text.includes('⏱ 耗时：'));
  }
});
