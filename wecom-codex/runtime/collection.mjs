export const collectionFields = Object.freeze({
  maxMessages: { type: 'integer', title: '每批消息上限（条）', minimum: 0, default: 0,
    description: '0 表示不限制条数，仍受文本和附件总量限制。' },
  maxAttachments: { type: 'integer', title: '每批附件上限（个）', minimum: 0, default: 0,
    description: '0 表示不限制个数，仍受附件总量限制。' },
  maxTextChars: { type: 'integer', title: '文本总量（字符）', minimum: 1, default: 100_000 },
  maxAttachmentMiB: { type: 'integer', title: '附件总量（MiB）', minimum: 1, default: 100 },
});
export const defaultCollectionLimits = Object.freeze(Object.fromEntries(
  Object.entries(collectionFields).map(([key, field]) => [key, field.default]),
));

export function validateCollectionLimits(value = defaultCollectionLimits) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !Object.hasOwn(collectionFields, key))) {
    throw new Error('请填写有效的材料收集设置。');
  }
  const limits = { ...defaultCollectionLimits, ...value };
  for (const [key, field] of Object.entries(collectionFields)) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < field.minimum) {
      throw new Error(`${field.title}需为${field.minimum === 0 ? '非负' : '正'}整数。`);
    }
  }
  if (!Number.isSafeInteger(limits.maxAttachmentMiB * 1024 * 1024)) throw new Error('附件总量设置过大。');
  return limits;
}

export function textCharacters(input) {
  let count = 0;
  for (const item of input.items) {
    if (item.type === 'text') for (const _ of item.text) count++;
  }
  return count;
}

function dimensions(draft, limits) {
  return [
    { name: '消息条数', used: draft.inputs.length, limit: limits.maxMessages },
    { name: '附件个数', used: draft.mediaCount, limit: limits.maxAttachments },
    { name: '文本字符数', used: draft.textChars, limit: limits.maxTextChars },
    { name: '附件总量', used: draft.attachmentBytes, limit: limits.maxAttachmentMiB * 1024 * 1024 },
  ];
}

export function collectionCapacity(limits) {
  return `消息${limits.maxMessages ? `最多 ${limits.maxMessages} 条` : '条数不限'}，附件${limits.maxAttachments
    ? `最多 ${limits.maxAttachments} 个` : '个数不限'}，文本最多 ${limits.maxTextChars} 字符，附件合计最多 ${limits.maxAttachmentMiB} MiB。`;
}

export function collectionWarning(draft, limits) {
  const near = dimensions(draft, limits).filter(item => item.limit > 0 && item.used >= item.limit * 0.8);
  if (!near.length) return '';
  const reached = near.filter(item => item.used >= item.limit).map(item => item.name);
  const approaching = near.filter(item => item.used < item.limit).map(item => item.name);
  const warnings = [reached.length ? `已达到${reached.join('、')}上限` : '',
    approaching.length ? `接近${approaching.join('、')}上限` : ''].filter(Boolean);
  return `\n${warnings.join('；')}。可发 /analyze 提交，或在插件设置中调整收集上限；未提交前不会自动分析。`;
}

export function collectionProgress(draft) {
  const size = (draft.attachmentBytes / (1024 * 1024)).toFixed(2);
  return `${draft.mediaCount} 个附件，文本 ${draft.textChars} 字符，附件 ${size} MiB`;
}

export function collectionRejection(draft, input, limits) {
  const reasons = [];
  if (limits.maxMessages && draft.inputs.length + 1 > limits.maxMessages) reasons.push(`消息超过 ${limits.maxMessages} 条`);
  if (limits.maxAttachments && draft.mediaCount + input.media.length > limits.maxAttachments) {
    reasons.push(`附件超过 ${limits.maxAttachments} 个`);
  }
  if (draft.textChars + textCharacters(input) > limits.maxTextChars) reasons.push(`文本超过 ${limits.maxTextChars} 字符`);
  return reasons.join('；');
}
