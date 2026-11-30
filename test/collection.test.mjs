import assert from 'node:assert/strict';
import test from 'node:test';
import { collectionCapacity, collectionProgress, collectionRejection, collectionWarning, defaultCollectionLimits,
  textCharacters, validateCollectionLimits } from '../wecom-codex/runtime/collection.mjs';

test('collection defaults remove count caps while validating configurable capacity', () => {
  assert.deepEqual(validateCollectionLimits(), {
    maxMessages: 0, maxAttachments: 0, maxTextChars: 100000, maxAttachmentMiB: 100,
  });
  assert.equal(validateCollectionLimits({ maxMessages: 50 }).maxTextChars, 100000);
  for (const input of [null, [], { maxMessages: -1 }, { maxAttachments: '4' }, { maxTextChars: 0 },
    { maxAttachmentMiB: Number.MAX_SAFE_INTEGER }, { unknown: 1 }]) {
    assert.throws(() => validateCollectionLimits(input));
  }
  assert.match(collectionCapacity(defaultCollectionLimits), /消息条数不限，附件个数不限/u);
});

test('character counts, boundaries and advance warnings describe the actual collection', () => {
  const input = { items: [{ type: 'text', text: '中🙂文' }, { type: 'text', text: '引用' }], media: [{}] };
  assert.equal(textCharacters(input), 5);
  const limits = { maxMessages: 5, maxAttachments: 2, maxTextChars: 10, maxAttachmentMiB: 1 };
  const draft = { inputs: [], mediaCount: 0, textChars: 0, attachmentBytes: 0 };
  assert.equal(collectionRejection(draft, input, limits), '');
  draft.inputs = Array(4).fill({});
  draft.mediaCount = 2;
  draft.textChars = 6;
  assert.match(collectionRejection(draft, input, limits), /附件超过 2 个；文本超过 10 字符/u);
  assert.match(collectionWarning(draft, limits), /已达到附件个数上限；接近消息条数上限/u);
  draft.mediaCount = 0;
  assert.match(collectionWarning(draft, limits), /接近消息条数上限/u);
  draft.inputs.push({});
  assert.match(collectionRejection(draft, input, limits), /消息超过 5 条/u);
  assert.match(collectionProgress(draft), /0 个附件，文本 6 字符，附件 0.00 MiB/u);
});
