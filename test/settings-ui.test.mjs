import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInContext, createContext } from 'node:vm';
import test from 'node:test';

const html = await readFile(new URL('../wecom-codex/runtime/settings.html', import.meta.url), 'utf8');
const code = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gu)].at(-1)[1];
const controls = 'input, select, textarea, button, fieldset';

class Element {
  constructor(tagName, attributes = {}) {
    Object.assign(this, attributes); this.tagName = tagName; this.children = []; this.dataset = {}; this.listeners = {};
    this.value = attributes.value ?? ''; this.defaultValue = this.value; this.checked = Object.hasOwn(attributes, 'checked');
    this.disabled = Object.hasOwn(attributes, 'disabled'); this.hidden = Object.hasOwn(attributes, 'hidden');
    this.classes = new Set((attributes.class ?? '').split(' ').filter(Boolean));
    this.classList = { add: name => this.classes.add(name), toggle: (name, on) => on ? this.classes.add(name) : this.classes.delete(name) };
  }
  matches(selector) { return selector.split(',').some(raw => {
    const value = raw.trim();
    if (value.startsWith('.')) return this.classes.has(value.slice(1));
    if (value === 'form[data-dirty]') return this.tagName === 'form' && Object.hasOwn(this.dataset, 'dirty');
    return this.tagName === value;
  }); }
  querySelectorAll(selector) { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) ?? null; }
  append(...children) { for (const child of children) { child.parentElement = this; this.children.push(child); } }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  addEventListener(type, callback) { (this.listeners[type] ??= []).push(callback); }
  reset() { for (const control of this.querySelectorAll(controls)) { control.value = control.defaultValue; control.checked = false; } }
  focus() { this.focused = true; }
}

function fixture(t) {
  const document = new Element('document'); const ids = new Map(); const stack = [document];
  const markup = html.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gu, '');
  for (const match of markup.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>/gu)) {
    const [, close, tag, raw] = match;
    if (close) { while (stack.length > 1 && stack.at(-1).tagName !== tag) stack.pop(); if (stack.length > 1) stack.pop(); continue; }
    const attributes = Object.fromEntries([...raw.matchAll(/([\w-]+)(?:="([^"]*)")?/gu)].map(x => [x[1], x[2] ?? '']));
    const element = new Element(tag, attributes); stack.at(-1).append(element); if (element.id) ids.set(element.id, element);
    if (!['meta', 'input', 'br', 'hr', 'link'].includes(tag)) stack.push(element);
  }
  const calls = []; const timers = new Set();
  const window = { listeners: {}, addEventListener(type, callback) { (this.listeners[type] ??= []).push(callback); }, postMessage(message) { calls.push(message); } };
  window.parent = window;
  const context = createContext({ window, document: { getElementById: id => ids.get(id), querySelectorAll: selector => document.querySelectorAll(selector),
    querySelector: selector => document.querySelector(selector), createElement: tag => new Element(tag) },
    Option: class extends Element { constructor(label, value) { super('option', { value }); this.textContent = label; } },
    setTimeout: (callback, delay) => { const timer = setTimeout(callback, delay); timers.add(timer); return timer; },
    clearTimeout: timer => { clearTimeout(timer); timers.delete(timer); }, crypto: { randomUUID: () => 'synthetic-request' },
    observeAppContentSize: () => () => {}, console });
  runInContext(code, context); t.after(() => { for (const timer of timers) clearTimeout(timer); });
  const get = id => ids.get(id);
  const flush = async () => { for (let i = 0; i < 16; i++) await Promise.resolve(); };
  return { get, calls, flush, run: source => runInContext(source, context),
    async next(name) { await flush(); const call = calls.find(item => !item.taken && (item.params?.name ?? item.method) === name); assert.ok(call, 'Expected RPC ' + name); call.taken = true; return call; },
    respond(call, value, error = false, rpc = false) {
      const result = error ? { isError: true, content: [{ type: 'text', text: value }] } : rpc ? value : { structuredContent: value };
      for (const callback of window.listeners.message) callback({ source: window, data: { jsonrpc: '2.0', id: call.id, result } });
    },
    submit(id) { const form = get(id); return (form.onsubmit ?? form.listeners.submit[0])({ preventDefault() {} }); },
    type(id, value) { const field = get(id); if (field.disabled || field.closest('fieldset')?.disabled) return false;
      field.value = value; field.oninput?.(); for (let parent = field; parent; parent = parent.parentElement) for (const callback of parent.listeners.input ?? []) callback(); return true; },
  };
}

const settings = {
  values: { model: 'synthetic-model', reasoningEffort: 'high', messageMode: 'steer', taskTimeoutMinutes: 0,
    collectionLimits: { maxMessages: 0, maxAttachments: 0, maxTextChars: 100000, maxAttachmentMiB: 100 },
    persona: { style: 'default', instructions: '' }, localNotices: true, noticeSchedule: { mode: 'all', start: '09:00', end: '18:00' }, memberAccess: 'owner',
    memory: { enabled: true, autoMemory: false, capacity: 100, directory: '/synthetic/memory' } },
  schema: { properties: { reasoningEffort: { enum: ['low', 'high'] }, messageMode: { oneOf: [{ title: '补充', const: 'steer' }] },
    noticeSchedule: { properties: { mode: { oneOf: ['all', 'quiet', 'only'].map(value => ({ const: value, title: value })) } } },
    taskTimeoutMinutes: { maximum: 1440 }, collectionLimits: { properties: { maxMessages: {}, maxAttachments: {}, maxTextChars: {}, maxAttachmentMiB: {} } },
    persona: { properties: { style: { oneOf: [{ title: '默认', const: 'default' }] }, instructions: { maxLength: 600 } } }, memberAccess: { enum: ['owner'] } } },
};
const bot = { botId: 'synthetic-bot', workspace: '/synthetic/workspace', configured: true, publicKey: 'synthetic-key', token: 'fresh-token', status: { connected: true, paired: true } };
const office = { installed: true, authorized: true, renewing: false, health: { state: 'available', checkedAt: 1 } };
const memories = (key = 'private', scope = 'workspace:synthetic') => ({ contextKey: key, scope, group: key === 'group', entries: [],
  suggestions: [], changes: [], used: 0, capacity: 100, always: 0, learning: {}, contexts: [{ key: 'private', label: '本人私聊' }, { key: 'group', label: '群聊', group: true }] });

function memoryFixture(t) {
  const f = fixture(t); f.run('memoryData=' + JSON.stringify(memories()) + ';memoryFormContext={key:memoryData.contextKey,scope:memoryData.scope}');
  f.get('memory-fields').disabled = false; f.get('memory-entry-save').disabled = false; return f;
}

test('form saves lock inputs and restore prior disabled state on success and failure', async t => {
  const f = fixture(t); f.get('model-save').disabled = false; f.type('model', 'old-model'); f.get('effort').value = 'high';
  const saving = f.submit('model-form'); const call = await f.next('wecom.settings.update');
  assert.equal(f.get('model').disabled, true); assert.equal(f.type('model', 'unsaved-during-save'), false);
  f.respond(call, { values: { ...settings.values, model: 'old-model' } }); await saving;
  assert.equal(f.get('model').value, 'old-model'); assert.equal(f.get('model').disabled, false); assert.equal(f.get('model-form').dataset.dirty, undefined);
  f.type('model', 'retry-model'); f.get('effort').disabled = true;
  const failed = f.submit('model-form'); f.respond(await f.next('wecom.settings.update'), '保存失败', true); await failed;
  assert.equal(f.get('model').disabled, false); assert.equal(f.get('effort').disabled, true); assert.equal(f.get('model-form').dataset.dirty, 'true');
});

test('memory writes lock the range and editor through refresh and reject concurrent writes', async t => {
  const f = memoryFixture(t); f.type('memory-text', 'synthetic preference'); f.get('memory-scope').value = 'global'; f.get('memory-mode').value = 'relevant';
  const saving = f.submit('memory-entry-form'); const change = await f.next('wecom.memory.change');
  assert.equal(f.get('memory-context').disabled, true); assert.equal(f.type('memory-text', 'lost edit'), false);
  f.get('memory-restore').value = '{}'; await f.get('memory-restore-button').onclick();
  assert.equal(f.calls.filter(call => call.params?.name === 'wecom.memory.change').length, 1);
  f.respond(change, { message: '已保存' }); const refresh = await f.next('wecom.memory.list');
  assert.equal(f.get('memory-context').disabled, true); f.respond(refresh, memories()); await saving;
  assert.equal(f.get('memory-context').disabled, false); assert.equal(f.get('memory-fields').disabled, false); assert.equal(f.get('memory-text').value, '');
});

test('late exports cannot cross context or scope and only the most recent export wins', async t => {
  const f = memoryFixture(t); const old = f.get('memory-json').onclick(); const oldCall = await f.next('wecom.memory.export');
  const switching = f.run("refreshMemories('group')"); f.respond(await f.next('wecom.memory.list'), memories('group')); await switching;
  f.respond(oldCall, { text: 'PRIVATE BACKUP' }); await old;
  assert.equal(f.get('memory-export').value, ''); assert.equal(f.get('memory-download').hidden, true);
  const json = f.get('memory-json').onclick(); const jsonCall = await f.next('wecom.memory.export');
  const markdown = f.get('memory-md').onclick(); f.respond(await f.next('wecom.memory.export'), { text: 'LATEST MARKDOWN' }); await markdown;
  f.respond(jsonCall, { text: 'OLD JSON' }); await json; assert.equal(f.get('memory-export').value, 'LATEST MARKDOWN');
  const scoped = f.get('memory-json').onclick(); const scopedCall = await f.next('wecom.memory.export');
  f.run("memoryData.scope='workspace:changed'"); f.respond(scopedCall, { text: 'OLD WORKSPACE' }); await scoped;
  assert.equal(f.get('memory-export').value, 'LATEST MARKDOWN');
});

test('file reads respect context, request order and later manual paste', async t => {
  const f = memoryFixture(t); let resolveFirst; f.get('memory-file').files = [{ size: 3, text: () => new Promise(resolve => { resolveFirst = resolve; }) }];
  const first = f.get('memory-file').onchange(); f.get('memory-file').files = [{ size: 3, text: async () => 'SECOND' }];
  await f.get('memory-file').onchange(); resolveFirst('FIRST'); await first; assert.equal(f.get('memory-restore').value, 'SECOND');
  let resolveOld; f.get('memory-file').files = [{ size: 3, text: () => new Promise(resolve => { resolveOld = resolve; }) }];
  const old = f.get('memory-file').onchange(); f.type('memory-restore', 'MANUAL'); resolveOld('OLD'); await old;
  assert.equal(f.get('memory-restore').value, 'MANUAL');
  const switchingRead = f.get('memory-file').onchange(); f.run("memoryData=" + JSON.stringify(memories('group'))); resolveOld('PRIVATE FILE'); await switchingRead;
  assert.equal(f.get('memory-restore').value, 'MANUAL');
});

test('bot save renews its key, keeps failed Secret input, and stays locked until status refresh completes', async t => {
  const f = fixture(t); f.get('bot-save').disabled = false; f.type('bot-id', 'synthetic-bot'); f.type('workspace', '/synthetic/workspace'); f.type('secret', 'synthetic-secret');
  f.run("credentialKey={token:'expired-token'};seal=async(secret,key)=>secret+':'+key");
  const saving = f.submit('bot-form'); f.respond(await f.next('wecom.settings.botRead'), bot);
  const save = await f.next('wecom.settings.botSave'); assert.equal(save.params.arguments.token, 'fresh-token');
  assert.equal(save.params.arguments.sealedSecret, 'synthetic-secret:synthetic-key'); assert.equal(save.params.arguments.secret, undefined);
  assert.equal(f.get('secret').value, 'synthetic-secret'); assert.equal(f.get('secret').disabled, true);
  f.respond(save, '合成验证失败', true); const refresh = await f.next('wecom.settings.botRead');
  assert.equal(f.get('bot-save').disabled, true); f.respond(refresh, bot); await saving;
  assert.equal(f.get('secret').value, 'synthetic-secret'); assert.equal(f.get('bot-save').disabled, false);
  const success = f.submit('bot-form'); f.respond(await f.next('wecom.settings.botRead'), bot);
  f.respond(await f.next('wecom.settings.botSave'), { paired: true }); const cli = await f.next('wecom.cli.status');
  assert.equal(f.get('secret').value, ''); assert.equal(f.get('bot-save').disabled, true);
  f.respond(cli, '合成办公检查失败', true); f.respond(await f.next('wecom.settings.botRead'), bot); await success;
  assert.match(f.get('bot-status').textContent, /已连接/u); assert.equal(f.get('bot-save').disabled, false);
});

test('initial failures are visible outside collapsed groups and retry preserves loaded or edited fields', async t => {
  const f = fixture(t); const loading = f.run('initializeSettings()'); f.respond(await f.next('ui/initialize'), {}, false, true);
  f.respond(await f.next('wecom.settings.read'), '合成设置加载失败', true);
  f.respond(await f.next('wecom.settings.botRead'), bot); f.respond(await f.next('wecom.cli.status'), office); await loading;
  assert.equal(f.get('load-feedback').hidden, false); assert.match(f.get('load-status').textContent, /合成设置加载失败/u);
  assert.match(f.get('model-summary').textContent, /读取未完成/u); assert.equal(f.get('load-retry').disabled, false);
  f.type('bot-id', 'edited-bot'); f.type('model', 'unsaved-model'); const before = f.calls.length;
  const retry = f.get('load-retry').onclick(); f.respond(await f.next('wecom.settings.read'), settings); await retry;
  assert.equal(f.get('model').value, 'unsaved-model'); assert.equal(f.get('effort').value, 'high'); assert.equal(f.get('bot-id').value, 'edited-bot');
  assert.equal(f.get('model-form').dataset.dirty, 'true'); assert.equal(f.get('load-feedback').hidden, true);
  assert.equal(f.calls.slice(before).filter(call => call.params?.name === 'wecom.settings.botRead' || call.params?.name === 'wecom.cli.status').length, 0);
  assert.equal(f.get('bot-group').open, undefined);
});

test('memory editor starts collapsed, opens for edits and closes after cancel or save without discarding a collapsed draft', async t => {
  const f = memoryFixture(t); const editor = f.get('memory-editor');
  assert.equal(Boolean(editor.open), false); assert.equal(f.get('memory-editor-title').tagName, 'summary');
  assert.notEqual(f.get('memory-editor-title').tabindex, '-1');
  const entry = { id: 'M0001', revision: 1, text: 'Original preference', tags: ['表达'], mode: 'relevant', category: 'preference', scope: 'global', origin: 'manual' };
  const data = { ...memories(), entries: [entry], used: 1 };
  f.run('memoryData=' + JSON.stringify(data) + ';renderMemories()');
  const edit = () => f.get('memory-list').children[0].children.at(-1).children[0].onclick();
  await edit(); assert.equal(editor.open, true); assert.equal(f.get('memory-editor-title').textContent, '编辑 M0001');
  f.type('memory-text', 'Unsaved preference'); editor.open = false;
  assert.equal(f.get('memory-text').value, 'Unsaved preference'); assert.equal(f.get('memory-entry-form').dataset.dirty, 'true');
  f.get('memory-entry-cancel').onclick(); assert.equal(editor.open, false); assert.equal(f.get('memory-editor-title').textContent, '添加一条记忆');
  await edit(); const saving = f.submit('memory-entry-form');
  f.respond(await f.next('wecom.memory.change'), { message: '已保存' }); f.respond(await f.next('wecom.memory.list'), data); await saving;
  assert.equal(editor.open, false); assert.equal(f.get('memory-editor-title').textContent, '添加一条记忆');
});

test('office status distinguishes identity from capability and keeps changed options during a check', async t => {
  const f = fixture(t);
  const state = { automatic:true, reminders:false, checkedAt:100, items:[{label:'消息会话',state:'expired'}] };
  const loading = f.run('loadCli()');
  f.respond(await f.next('wecom.cli.status'), { ...office, office:state });
  await loading;
  assert.match(f.get('office-summary').textContent, /1 项已过期/);
  f.get('office-alert').checked = true;
  f.type('office-alert', 'on');
  const checking = f.get('office-check').onclick();
  f.respond(await f.next('wecom.office.check'), { ...state, items:[{label:'消息会话',state:'available'}] });
  await checking;
  assert.equal(f.get('office-alert').checked,true);
  assert.match(f.get('office-summary').textContent,/查询正常/);
  const saving = f.submit('office-form');
  const request = await f.next('wecom.office.configure');
  assert.equal(request.params.arguments.reminders,true);
  f.respond(request, {...state,reminders:true});
  await saving;
  assert.equal(f.get('office-form').dataset.dirty,undefined);
});

test('notice hours preview the next day and survive the master switch and save', async t => {
  const f = fixture(t);
  const load = f.run('loadSettings()');
  f.respond(await f.next('wecom.settings.read'), settings);
  await load;
  assert.equal(f.get('notice-range').hidden, true);
  f.type('notice-mode', 'quiet');
  f.type('notice-start', '22:30');
  f.type('notice-end', '07:00');
  assert.equal(f.get('notice-range').hidden, false);
  assert.match(f.get('notice-note').textContent, /22:30–次日 07:00 暂停提醒/u);
  f.get('local-notices').checked = false;
  f.type('local-notices', 'on');
  assert.equal(f.get('notice-options').hidden, true);
  assert.equal(f.get('notice-end').disabled, true);
  f.get('local-notices').checked = true;
  f.type('local-notices', 'on');
  assert.equal(f.get('notice-end').value, '07:00');
  f.type('notice-end', '22:30');
  const before = f.calls.length;
  await f.submit('preferences-form');
  assert.equal(f.calls.length, before);
  f.type('notice-end', '07:00');
  const saving = f.submit('preferences-form');
  const req = await f.next('wecom.settings.update');
  const sent = req.params.arguments.set;
  assert.deepEqual({ ...sent.noticeSchedule }, { mode:'quiet', start:'22:30', end:'07:00' });
  f.respond(req, { values: { ...settings.values, ...sent } });
  await saving;
  assert.match(f.get('preferences-summary').textContent, /次日 07:00 免打扰/u);
  f.type('notice-mode', 'only');
  assert.match(f.get('notice-note').textContent, /发送提醒/u);
});
