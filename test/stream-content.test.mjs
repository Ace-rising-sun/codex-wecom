import assert from 'node:assert/strict';
import test from 'node:test';
import { attachmentLinks, attachmentPreview } from '../wecom-codex/runtime/media.mjs';
import { clipUtf8, streamContent } from '../wecom-codex/runtime/stream-content.mjs';

test('native disclosure stays open only while waiting and closes before body or completion', () => {
  assert.equal(streamContent({ process: '正在查阅资料' }), '<think>正在查阅资料');
  assert.equal(streamContent({ process: '已定位资料', text: '答案' }), '<think>已定位资料</think>\n\n答案');
  assert.equal(streamContent({ process: '已完成', finish: true }), '<think>已完成</think>');
  assert.equal(streamContent({ text: '你好', finish: true }), '你好');
});

test('literal thinking tags cannot inject or close the native process lane', () => {
  const value = streamContent({ process: '摘要 <think>例子</think>', text: '`</think>` 与 <THINK>字面标签</THINK>', finish: true });
  assert.equal((value.match(/<think>/gu) ?? []).length, 1);
  assert.equal((value.match(/<\/think>/gu) ?? []).length, 1);
  assert.match(value, /&lt;THINK&gt;/u);
});

test('UTF-8 budgets preserve answer, closing tags and duration ahead of lengthy process text', () => {
  const footer = '⏱ 耗时：1 分 23 秒';
  for (const maxBytes of [256, 5500, 20_000]) {
    const value = streamContent({ process: '已核对资料。🐶\n\n'.repeat(1500), text: '答复🧑‍💻'.repeat(6000), footer, finish: true, maxBytes });
    assert.ok(Buffer.byteLength(value) <= maxBytes);
    assert.match(value, /^<think>[\s\S]*?<\/think>\n\n答复/u);
    assert.ok(value.endsWith(footer)); assert.ok(!value.includes('\uFFFD'));
  }
  assert.equal(clipUtf8('狗🐶', 6), '狗…');
});

test('every partial local attachment link remains private until it becomes a display label', () => {
  for (const target of ['/tmp/private-artifact/report.txt', 'sandbox:/tmp/private-artifact/report.txt',
    process.platform === 'win32' ? 'file:///C:/private-artifact/report.txt' : 'file:///tmp/private-artifact/report.txt', 'C:/private-artifact/report.txt']) {
    const text = `报告如下：\n[下载报告](<${target}>)`;
    for (let at = 0; at <= text.length; at++) {
      const preview = attachmentPreview(text.slice(0, at), '/tmp');
      assert.doesNotMatch(preview, /private-artifact|file:\/\/\/|sandbox:|C:\//u);
    }
    assert.ok(attachmentPreview(text, '/tmp').includes('报告如下：'));
  }
  const image = '![图](</tmp/private-artifact/picture.png>)';
  for (let at = 0; at <= image.length; at++) assert.doesNotMatch(attachmentPreview(image.slice(0, at), '/tmp'), /private-artifact/u);
  assert.equal(attachmentLinks(image, '/tmp').attachments.length, 1);
});

test('live preview preserves examples and supports nested/escaped link targets without changing final extraction', () => {
  const text = '请查看 [报告](</tmp/report (1).txt>)。\n`[示例](/tmp/example.txt)`\n```text\n[代码](/tmp/code.txt)\n```';
  const final = attachmentLinks(text, '/tmp');
  assert.equal(attachmentPreview(text, '/tmp'), final.text);
  assert.equal(final.attachments.length, 1);
  assert.ok(final.text.includes('/tmp/example.txt')); assert.ok(final.text.includes('/tmp/code.txt'));
});

test('final sanitizing preserves plain unmatched labels but labels an incomplete link', () => {
  assert.equal(attachmentPreview('正文 [备注', '/tmp', { final: true }), '正文 [备注');
  assert.equal(attachmentPreview('正文 [报告](/tmp/private-artifact/result.txt', '/tmp', { final: true }), '正文 「报告」（链接未完整）');
});

test('angle-bracket targets with leading whitespace and a right parenthesis stay private', () => {
  const text = '[报告]( </tmp/private-artifact/report).txt> )';
  for (let at = 0; at <= text.length; at++) {
    assert.doesNotMatch(attachmentPreview(text.slice(0, at), '/tmp'), /private-artifact/u);
    assert.doesNotMatch(attachmentPreview(text.slice(0, at), '/tmp', { final: true }), /private-artifact/u);
  }
  assert.equal(attachmentLinks(text, '/tmp').attachments.length, 1);
  assert.equal(attachmentLinks(text, '/tmp').attachments[0].name, 'report).txt');
});
