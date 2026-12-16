import { join } from 'node:path';
import { directory, prepareDirectory, readJson, saveJson } from './local.mjs';
import { defaultCollectionLimits, validateCollectionLimits } from './collection.mjs';
import { memoryDirectory } from './memory.mjs';

export const defaultModelSettings = Object.freeze({ model: 'gpt-6.2-sol', reasoningEffort: 'high' });
export const efforts = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const memberAccessModes = Object.freeze({
  owner: '仅本人（可私聊和群聊）',
  group: '全部（本人可私聊和群聊，其他人仅群聊）',
  all: '全部（可私聊和群聊）',
});
const modelPattern = /^[\w][\w.\/:+-]{0,127}$/;
const file = join(directory, 'model.json');
const accessFile = join(directory, 'member-access.json');
const preferencesFile = join(directory, 'preferences.json');
export const personaStyles = Object.freeze({
  default: { label: '默认', instruction: '使用默认交流风格。以前轮次的企微人设已取消。' },
  professional: { label: '专业助手', instruction: '简洁、专业。先说结论，再按需要列出结果、证据和待处理事项。' },
  friendly: { label: '轻松搭档', instruction: '像熟悉的同事一样自然、轻松。称呼随和，偶尔用恰当的表情，关键结论保持清楚准确。' },
  custom: { label: '自定义' },
});
export const personaLimit = 600;
export const maxTaskTimeoutMinutes = 1440;
export const messageModes = Object.freeze({
  immediate: '逐条处理',
  steer: '运行中补充',
});
export const defaultMemorySettings = Object.freeze({ enabled: true, autoMemory: false,
  capacity: 100, directory: join(directory, 'memory') });
export function validateMemorySettings(value = defaultMemorySettings) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !Object.hasOwn(defaultMemorySettings, key))) throw new Error('记忆设置格式无效。');
  const result = { ...defaultMemorySettings, ...value };
  if (typeof result.enabled !== 'boolean' || typeof result.autoMemory !== 'boolean') throw new Error('请选择记忆及自动整理的开关。');
  if (!Number.isInteger(result.capacity) || result.capacity < 1 || result.capacity > 1000) throw new Error('记忆容量需为 1 到 1000 条。');
  result.directory = memoryDirectory(result.directory);
  return result;
}
export const noticeModes = Object.freeze({ all: '全天提醒', quiet: '指定时段免打扰', only: '仅在指定时段提醒' });
const defaultSchedule = Object.freeze({ mode: 'all', start: '09:00', end: '18:00' });
const timePattern = /^(?:[01]\d|2[0-3]):[0-5]\d$/u;

function validateSchedule(value = defaultSchedule) {
  if (!value || typeof value.mode !== 'string' || !Object.hasOwn(noticeModes, value.mode)
    || Object.keys(value).some(key => !Object.hasOwn(defaultSchedule, key))) throw new Error('请选择有效的提醒时间。');
  const { mode, start, end } = value;
  if (![start, end].every(time => typeof time === 'string' && timePattern.test(time))) {
    throw new Error('请选择开始和结束时间。');
  }
  if (start === end) throw new Error('开始和结束时间不能相同。');
  return { mode, start, end };
}

export function shouldNotifyLocal({ localNotices, noticeSchedule = defaultSchedule }, now = new Date()) {
  if (!localNotices) return false;
  const { mode, start, end } = noticeSchedule;
  if (mode === 'all') return true;
  const time = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  const inside = start < end ? time >= start && time < end : time >= start || time < end;
  return mode === 'only' ? inside : !inside;
}

const defaultPreferences = { persona: { style: 'default', instructions: '' }, localNotices: true,
  taskTimeoutMinutes: 0, messageMode: 'immediate', collectionLimits: defaultCollectionLimits, memory: defaultMemorySettings };

function validatePreferences(values) {
  const { persona, localNotices, taskTimeoutMinutes = 0, messageMode = 'immediate' } = values;
  if (!persona || typeof persona.style !== 'string' || !Object.hasOwn(personaStyles, persona.style)
    || typeof persona.instructions !== 'string' || persona.instructions.length > personaLimit) {
    throw new Error('请选择有效的人设，自定义说明最多 600 字。');
  }
  const instructions = persona.instructions.trim();
  if (persona.style === 'custom' && !instructions) throw new Error('请填写自定义人设。');
  if (typeof localNotices !== 'boolean') throw new Error('请选择是否发送本机会话结束提醒。');
  if (!Number.isInteger(taskTimeoutMinutes) || taskTimeoutMinutes < 0 || taskTimeoutMinutes > maxTaskTimeoutMinutes) {
    throw new Error(`执行时限需为 1 至 ${maxTaskTimeoutMinutes} 分钟，关闭时设为 0。`);
  }
  if (typeof messageMode !== 'string' || !Object.hasOwn(messageModes, messageMode)) {
    throw new Error('请选择有效的消息处理方式。');
  }
  return { persona: { style: persona.style, instructions }, localNotices, taskTimeoutMinutes, messageMode,
    noticeSchedule: validateSchedule(values.noticeSchedule),
    collectionLimits: validateCollectionLimits(values.collectionLimits), memory: validateMemorySettings(values.memory) };
}

export async function readPreferences() {
  const values = await readJson(preferencesFile, defaultPreferences);
  return validatePreferences(values.messageMode === 'collect' ? { ...values, messageMode: 'immediate' } : values);
}

export async function updatePreferences(changes) {
  const current = await readPreferences();
  if (Object.hasOwn(changes, 'collectionLimits')) {
    validateCollectionLimits(changes.collectionLimits);
    changes = { ...changes, collectionLimits: { ...current.collectionLimits, ...changes.collectionLimits } };
  }
  if (Object.hasOwn(changes, 'memory')) {
    validateMemorySettings(changes.memory);
    changes = { ...changes, memory: { ...current.memory, ...changes.memory } };
  }
  const values = validatePreferences({ ...current, ...changes });
  await prepareDirectory();
  await saveJson(preferencesFile, values);
  return values;
}

function validateMemberAccess(mode) {
  if (!Object.values(memberAccessModes).includes(mode)) throw new Error('请选择有效的企微使用权限。');
  return mode;
}

export async function readMemberAccess() {
  return validateMemberAccess(await readJson(accessFile, memberAccessModes.owner));
}

export async function updateMemberAccess(mode) {
  const value = validateMemberAccess(mode);
  await prepareDirectory();
  await saveJson(accessFile, value);
  return value;
}

function validate(values) {
  if (typeof values.model !== 'string' || !modelPattern.test(values.model)) {
    throw new Error('请填写有效的模型 ID。');
  }
  if (!efforts.includes(values.reasoningEffort)) throw new Error('请选择有效的推理强度。');
  return { model: values.model, reasoningEffort: values.reasoningEffort };
}

export async function readModelSettings(path = file) {
  return validate(await readJson(path, defaultModelSettings));
}

export async function updateModelSettings(changes, path = file) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length
    || Object.keys(changes).some(key => !Object.hasOwn(defaultModelSettings, key))) {
    throw new Error('请选择要更新的模型设置。');
  }
  const values = validate({ ...await readModelSettings(path), ...changes });
  if (path === file) await prepareDirectory();
  await saveJson(path, values);
  return values;
}
