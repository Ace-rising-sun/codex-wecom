import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskReply } from '../wecom-codex/runtime/task-reply.mjs';
import { fitProcessText, publicProcessText, streamContent } from '../wecom-codex/runtime/stream-content.mjs';

function fixture(t) {
  let time = 0;
  const frames = [];
  const task = new TaskReply({ stream: async (text, finish) => frames.push({ text, finish }),
    push: async text => frames.push({ text, pushed: true }), maySend: async () => true,
    preview: '核对资料', now: () => time });
  t.after(() => task.dispose());
  const note = (id, text) => task.event('item/completed', { item: { id, type: 'agentMessage', phase: 'commentary', text } });
  const summary = (id, values) => task.event('item/completed', { item: { id, type: 'reasoning', summary: values } });
  return { task, note, summary, frames, at: value => { time = value; } };
}

test('three public findings survive interleaved English headings and repeated tool statuses', async t => {
  const f = fixture(t);
  const notes = ['已确认：数据写入和缓存生效是两个阶段。', '已定位负责回放的参与节点。', '已验证：新版本要在缓存准备完成后生效。'];
  for (let i = 0; i < notes.length; i++) {
    f.note('c' + i, notes[i]); f.summary('r' + i, ['**Reviewing participant snippet**']);
    f.task.event('item/started', { item: { type: 'commandExecution' } });
    f.task.event('item/completed', { item: { type: 'commandExecution' } });
  }
  await f.task.finish('正文结果');
  const output = f.frames.at(-1).text;
  for (const note of notes) assert.ok(output.includes(note));
  assert.ok(output.indexOf(notes[0]) < output.indexOf(notes[1]));
  assert.ok(output.indexOf(notes[1]) < output.indexOf(notes[2]));
  assert.doesNotMatch(output, /Reviewing|正在执行操作|操作已结束|本轮已结束/u);
});

test('all public summary parts and paragraphs are kept instead of only the latest part or first line', t => {
  const f = fixture(t);
  const fields = { itemId: 'r', summaryIndex: 0 };
  f.task.event('item/reasoning/summaryTextDelta', { ...fields, delta: '**Gathering runtime inputs**' });
  f.task.event('item/reasoning/summaryTextDelta', { ...fields, summaryIndex: 1, delta: '已确认入口正常。\n\n第二段记录了缓存结果。' });
  f.task.event('item/reasoning/summaryTextDelta', { ...fields, summaryIndex: 2, delta: '第三段说明验证方式。' });
  const output = f.task.process(true);
  assert.equal(output, '已确认入口正常。\n\n第二段记录了缓存结果。\n\n第三段说明验证方式。');
  f.summary('r', ['**Gathering runtime inputs**', '完整快照已经核对。\n\n快照第二段。']);
  assert.equal(f.task.process(true), '完整快照已经核对。\n\n快照第二段。');
});

test('the dedicated formatter redacts later paragraphs without flattening useful text', () => {
  const raw = '**核对结果**\n\n已确认入口正常。\n\n第二段 token=fixture-value password=fixture-password /tmp/private-note/report.txt C:/private-note/report.txt\n第四行仍应保留。';
  const output = publicProcessText(raw);
  assert.match(output, /已确认入口正常。\n\n第二段/u);
  assert.ok(output.includes('\n第四行仍应保留。'));
  assert.doesNotMatch(output, /fixture-value|fixture-password|private-note|\*\*核对/u);
  assert.ok(output.includes('（已隐藏）')); assert.ok(output.includes('（本机文件）'));
});

test('heading-only cards disappear, while a bold complete public finding remains useful', async t => {
  assert.equal(publicProcessText('**Inspecting request routing**'), '');
  assert.equal(publicProcessText('## 核对参与方'), '');
  assert.equal(publicProcessText('**已确认连接正常。**'), '已确认连接正常。');
  assert.equal(publicProcessText('__已确认连接正常。__'), '已确认连接正常。');
  assert.equal(publicProcessText('`__init__.py`'), '__init__.py');
  assert.equal(publicProcessText('**Checked the connection.**'), 'Checked the connection.');
  const f = fixture(t); f.summary('r', ['**Inspecting request routing**']);
  f.task.event('item/started', { item: { type: 'commandExecution' } });
  f.task.event('item/completed', { item: { type: 'commandExecution' } });
  await f.task.finish('你好');
  assert.equal(f.frames.at(-1).text, '你好\n\n⏱ 耗时：不足 1 秒');
});

test('a completion snapshot without phase cannot move known commentary into the answer lane', async t => {
  const f = fixture(t); await f.task.start(false);
  f.task.event('item/started', { item: { id: 'c', type: 'agentMessage', phase: 'commentary', text: '' } });
  f.task.event('item/agentMessage/delta', { itemId: 'c', delta: '已确认：公开说明仍属于过程。' });
  f.task.event('item/completed', { item: { id: 'c', type: 'agentMessage', text: '已确认：公开说明仍属于过程。' } });
  assert.equal(f.task.body, ''); assert.equal(f.task.isAnswer({ id: 'c', type: 'agentMessage' }), false);
  assert.ok(f.task.process(true).includes('公开说明'));
  f.task.event('item/started', { item: { id: 'a', type: 'agentMessage', phase: 'final_answer' } });
  f.task.event('item/agentMessage/delta', { itemId: 'a', delta: '最终正文' });
  f.at(300); await f.task.refresh();
  assert.match(f.frames.at(-1).text, /<\/think>\n\n最终正文$/u);
});

test('delta snapshots and duplicate paragraphs from other public items do not repeat the process', t => {
  const f = fixture(t);
  f.task.event('item/started', { item: { id: 'c', type: 'agentMessage', phase: 'commentary' } });
  f.task.event('item/agentMessage/delta', { itemId: 'c', delta: '已确认入口正常。' });
  f.note('c', '已确认入口正常。\n\n已核对缓存结果。');
  f.summary('r', ['已确认入口正常。', '已核对缓存结果。']);
  assert.equal(f.task.process(true), '已确认入口正常。\n\n已核对缓存结果。');
});

test('a long process preserves recent complete findings instead of clipping only the opening plan', () => {
  const old = ('最初准备读取资料。\n\n').repeat(30);
  const latest = '最终已验证：缓存版本和目标数据均一致。🐶';
  const text = fitProcessText(old + latest, 240);
  assert.ok(Buffer.byteLength(text) <= 240); assert.ok(text.endsWith(latest));
  assert.ok(text.startsWith('（部分过程已省略）'));
  assert.ok(!text.includes('\uFFFD'));
  const wire = streamContent({ process: old + latest, text: '正文', footer: '⏱ 耗时：5 秒', finish: true, maxBytes: 300 });
  assert.ok(wire.includes(latest)); assert.ok(Buffer.byteLength(wire) <= 300); assert.ok(wire.endsWith('⏱ 耗时：5 秒'));
});

test('oversized notes without a sentence boundary are omitted rather than displayed as fragments', () => {
  const text = fitProcessText('无边界'.repeat(1000) + '\n\n已完成验证。', 150);
  assert.ok(text.endsWith('已完成验证。')); assert.ok(!text.includes('无边界'));
  assert.equal(fitProcessText('无边界'.repeat(1000), 150), '');
});

test('after stream expiry a new public finding is included once in the next low-frequency push', async t => {
  const f = fixture(t); await f.task.start(false); f.task.activate();
  f.note('before', '已定位入口。'); f.at(300000); await f.task.refresh();
  f.note('after', '已确认：缓存生效还需等待版本切换。');
  f.at(360000); await f.task.refresh();
  assert.ok(f.frames.at(-1).pushed); assert.ok(f.frames.at(-1).text.includes('缓存生效还需等待版本切换'));
  assert.doesNotMatch(f.frames.at(-1).text, /<\/?think>/u);
  f.at(420000); await f.task.refresh();
  assert.ok(!f.frames.at(-1).text.includes('缓存生效还需等待版本切换'));
});

test('stopping retains verified public notes without keeping generic completion filler', async t => {
  const f = fixture(t); f.note('c', '已确认连接正常。');
  await f.task.finish('任务已停止。');
  const text = f.frames.at(-1).text;
  assert.match(text, /<think>已确认连接正常。<\/think>\n\n任务已停止。/u);
  assert.equal((text.match(/⏱ 耗时/g) ?? []).length, 1); assert.ok(!text.includes('本轮已结束'));
});

test('an empty started-summary snapshot does not suppress the subsequent live summary deltas', t => {
  const f = fixture(t);
  f.task.event('item/started', { item: { id: 'r', type: 'reasoning', summary: [] } });
  f.task.event('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: '已核对公开资料，当前结果可用于后续验证。' });
  assert.ok(f.task.process(false).includes('当前结果可用于后续验证'));
  f.summary('r', ['最终公开摘要已校订。']);
  assert.ok(f.task.process(true).includes('最终公开摘要已校订。'));
  assert.ok(!f.task.process(true).includes('当前结果可用于后续验证'));
});

test('structured and partially streamed secret values in later paragraphs are fully redacted', () => {
  const inputs = ['已核对配置。\n\n"token": "fixture-json-token", "password": "fixture-json-password"',
    '已核对配置。\n\npassword="fixture secret words"', "说明。\n\n'api_key': 'fixture quoted value'"];
  for (const input of inputs) {
    const text = publicProcessText(input);
    assert.doesNotMatch(text, /fixture|secret words|quoted value/u);
    for (let i = input.indexOf('fixture') + 1; i <= input.length; i++) {
      assert.doesNotMatch(publicProcessText(input.slice(0, i)), /fixture|secret words|quoted value/u);
    }
  }
});
