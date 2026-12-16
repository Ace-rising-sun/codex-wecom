import { constants, generateKeyPairSync, privateDecrypt, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { configureBot, readBotSettings } from './bot-settings.mjs';
import { checkCliAuthorization, cliStatus } from './cli.mjs';
import { officeStatus } from './office.mjs';
import { sharingStatus, changeSharing } from './sharing.mjs';
import { listHistory, openHistoryThread } from './history.mjs';
import { collectionFields } from './collection.mjs';
import { control, readBridgeStatus } from './local.mjs';
import { readAppView } from './app-view.mjs';
import { efforts, maxTaskTimeoutMinutes, memberAccessModes, messageModes, noticeModes, personaLimit, personaStyles, readMemberAccess, readModelSettings,
  readPreferences, updateMemberAccess, updateModelSettings, updatePreferences } from './model-settings.mjs';

const serverInfo = { name: 'wecom-settings', version: '0.15.0' };
const resourceUri = 'ui://wecom-codex/settings';
const resource = { uri: resourceUri, name: '企微 Codex 设置', mimeType: 'text/html;profile=mcp-app' };
const historyUri = 'ui://wecom-codex/history';
const historyResource = { uri: historyUri, name: '企微 Codex 会话历史', mimeType: 'text/html;profile=mcp-app' };
const settings = { readTool: 'wecom.settings.read', updateTool: 'wecom.settings.update' };
const nativeSettings = { readTool: 'wecom.settings.entry', updateTool: settings.updateTool };
const opener = 'wecom.settings.open';
const historyView = 'wecom.history.view';
const object = properties => ({ type: 'object', properties, additionalProperties: false });
const fields = {
  model: { type: 'string', title: '默认模型', description: '企微会话使用的模型 ID。', minLength: 1, maxLength: 128 },
  reasoningEffort: { type: 'string', title: '推理强度', enum: efforts },
  memberAccess: { type: 'string', title: '使用权限',
    description: '决定谁可以从企微向本机 Codex 派任务。群聊须先由配对账号启用。', enum: Object.values(memberAccessModes) },
  persona: { ...object({
    style: { type: 'string', oneOf: Object.entries(personaStyles).map(([key, style]) => ({ const: key, title: style.label })) },
    instructions: { type: 'string', maxLength: personaLimit },
  }), required: ['style', 'instructions'], title: '机器人人设' },
  localNotices: { type: 'boolean', title: '本机会话结束提醒' },
  noticeSchedule: { ...object({
    mode: { type: 'string', oneOf: Object.entries(noticeModes).map(([value, title]) => ({ const: value, title })) },
    start: { type: 'string' }, end: { type: 'string' },
  }), required: ['mode', 'start', 'end'], title: '提醒时间' },
  messageMode: { type: 'string', title: '消息处理方式',
    oneOf: Object.entries(messageModes).map(([value, title]) => ({ const: value, title })) },
  taskTimeoutMinutes: { type: 'integer', title: '执行时限（分钟）', minimum: 0, maximum: maxTaskTimeoutMinutes },
  collectionLimits: { ...object(collectionFields), title: '材料收集' },
  memory: { ...object({ enabled: { type: 'boolean' }, autoMemory: { type: 'boolean' },
    capacity: { type: 'integer', minimum: 1, maximum: 1000 }, directory: { type: 'string' } }), title: '助手记忆' },
};
const appOnly = { ui: { visibility: ['app'] } };
const tools = [
  { name: 'wecom.sharing.change', title: '管理本机命令和 DSH 技能', inputSchema: {
    ...object({ kind: { enum: ['command', 'dsh'], type: 'string' }, enabled: { type: 'boolean' } }),
    required: ['kind', 'enabled'] }, _meta: appOnly },
  { name: 'wecom.office.configure', title: '设置办公权限检查和提醒', inputSchema: {
    ...object({ automatic: { type: 'boolean' }, reminders: { type: 'boolean' } }),
    required: ['automatic', 'reminders'] }, _meta: appOnly },
  { name: 'wecom.office.check', title: '检查业务权限', inputSchema: object({}), _meta: appOnly },
  { name: 'wecom.memory.list', title: '读取助手记忆', inputSchema: object({ contextKey: { type: 'string', pattern: '^[a-f0-9]{64}$' } }),
    annotations: { readOnlyHint: true }, _meta: appOnly },
  { name: 'wecom.memory.export', title: '导出助手记忆', inputSchema: object({ contextKey: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    format: { type: 'string', enum: ['json', 'md'] } }), annotations: { readOnlyHint: true }, _meta: appOnly },
  { name: 'wecom.memory.change', title: '管理助手记忆', inputSchema: { ...object({ requestId: { type: 'string' },
    contextKey: { type: 'string', pattern: '^[a-f0-9]{64}$' }, expectedWorkspace: { type: 'string', pattern: '^workspace:[a-f0-9]{64}$' },
    action: { type: 'string', enum: ['add', 'update', 'delete', 'restore', 'accept', 'dismiss', 'undo'] }, id: { type: 'string' },
    text: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, mode: { type: 'string', enum: ['always', 'relevant'] },
    scope: { type: 'string', enum: ['global', 'workspace'] }, category: { type: 'string', enum: ['fact', 'preference'] },
    expectedRevision: { type: 'integer', minimum: 1 }, document: { type: 'string' } }),
    required: ['requestId', 'contextKey', 'expectedWorkspace', 'action'] }, _meta: appOnly },
  {
    name: 'wecom.cli.status', title: '查看企微办公授权', inputSchema: object({}),
    annotations: { readOnlyHint: true }, _meta: appOnly,
  },
  {
    name: 'wecom.cli.check', title: '检查企微办公授权', inputSchema: object({}),
    _meta: appOnly,
  },
  {
    name: nativeSettings.readTool, title: '读取企微设置入口', inputSchema: object({}),
    outputSchema: { type: 'object', properties: { schema: { type: 'object' }, values: { type: 'object' },
      layout: { type: 'array', items: { type: 'object' } } }, required: ['schema', 'values', 'layout'] },
    annotations: { readOnlyHint: true }, _meta: appOnly,
  },
  {
    name: settings.readTool, title: '读取企微设置', inputSchema: object({}),
    outputSchema: { type: 'object', properties: { schema: { type: 'object' }, values: { type: 'object' } },
      required: ['schema', 'values'] },
    annotations: { readOnlyHint: true }, _meta: appOnly,
  },
  {
    name: settings.updateTool, title: '保存企微设置',
    inputSchema: { ...object({ set: { ...object(fields), minProperties: 1 } }), required: ['set'] },
    outputSchema: { type: 'object', properties: { values: { type: 'object' } }, required: ['values'] },
    annotations: { destructiveHint: false }, _meta: appOnly,
  },
  {
    name: opener, title: '打开设置',
    description: '打开 Codex 桌面端的企微设置弹窗，管理连接、模型、执行、收集、回复、助手记忆和权限。',
    inputSchema: object({}),
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { visibility: ['model', 'app'], resourceUri },
      'openai/outputTemplate': resourceUri,
      'openai/ui': { entrypoints: [{ type: 'global' }] },
    },
  },
  {
    name: historyView, title: '会话历史',
    description: '查看本机企微 Codex 会话并打开原对话。',
    inputSchema: object({}),
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ['app'], resourceUri: historyUri }, 'openai/outputTemplate': historyUri },
  },
  {
    name: 'wecom.history.list', title: '读取企微会话历史',
    inputSchema: object({ cursor: { ...object({ updatedAt: { type: 'integer' }, id: { type: 'string' } }),
      required: ['updatedAt', 'id'] } }),
    annotations: { readOnlyHint: true }, _meta: appOnly,
  },
  {
    name: 'wecom.history.openThread', title: '打开原 Codex 会话',
    inputSchema: { ...object({ id: { type: 'string' } }), required: ['id'] },
    annotations: { destructiveHint: false }, _meta: appOnly,
  },
  {
    name: 'wecom.settings.botRead', title: '读取机器人配置', inputSchema: object({}),
    annotations: { readOnlyHint: true }, _meta: appOnly,
  },
  {
    name: 'wecom.settings.botSave', title: '保存机器人配置',
    inputSchema: { ...object({ botId: { type: 'string' }, workspace: { type: 'string' },
      token: { type: 'string' }, sealedSecret: { type: 'string' } }), required: ['botId', 'workspace', 'token'] },
    _meta: appOnly,
  },
];

const keys = new Map();
let savingBot = false;
let savingSettings = Promise.resolve();

async function memoryControl(path, args) {
  try { return await control(path, args); }
  catch (error) {
    if (['ENOENT', 'ECONNREFUSED', 'ECONNRESET'].includes(error.code)) {
      throw new Error('企微后台尚未连接，请先配置机器人并完成配对，再管理记忆。', { cause: error });
    }
    throw error;
  }
}

async function readSettings() {
  const [model, memberAccess, preferences] = await Promise.all([readModelSettings(), readMemberAccess(), readPreferences()]);
  return { ...model, memberAccess, ...preferences };
}

function newCredentialKey() {
  const now = Date.now();
  for (const [token, value] of keys) if (value.expires <= now) keys.delete(token);
  if (keys.size >= 8) keys.delete(keys.keys().next().value);
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const token = randomUUID();
  keys.set(token, { privateKey, expires: now + 600_000 });
  return { token, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64') };
}

function readSecret({ token, sealedSecret = '' }) {
  const key = keys.get(token);
  if (!key || key.expires <= Date.now()) throw new Error('配置表单已过期，请刷新后重试。');
  if (!sealedSecret) {
    keys.delete(token);
    return '';
  }
  try {
    const encrypted = Buffer.from(sealedSecret, 'base64');
    if (encrypted.length !== 384) throw new Error();
    const decoded = privateDecrypt({ key: key.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256' }, encrypted);
    const secret = decoded.toString('utf8');
    decoded.fill(0);
    keys.delete(token);
    return secret;
  } catch {
    throw new Error('无法读取加密的 Secret，请刷新后重试。');
  }
}

async function callTool(name, args) {
  switch (name) {
    case 'wecom.memory.list': return memoryControl('/memory/list', args);
    case 'wecom.memory.export': return memoryControl('/memory/export', args);
    case 'wecom.memory.change': return memoryControl('/memory/change', args);
    case 'wecom.sharing.change': return changeSharing(args);
    case 'wecom.office.configure': return control('/office/settings', args, 40_000);
    case 'wecom.office.check': return control('/office/check', {}, 40_000);
    case 'wecom.cli.status': return { ...await cliStatus(), office: await officeStatus(), sharing: sharingStatus() };
    case 'wecom.cli.check': await checkCliAuthorization({ force: true }); return cliStatus();
    case nativeSettings.readTool: return {
      schema: { type: 'object', properties: {} }, values: {},
      layout: [{ kind: 'group', title: '企微 Codex', items: [
        { kind: 'tool', tool: opener }, { kind: 'tool', tool: historyView },
      ] }],
    };
    case settings.readTool: return { schema: { type: 'object', properties: fields }, values: await readSettings() };
    case settings.updateTool: {
      const changes = args.set;
      if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('请选择要更新的企微设置。');
      const update = savingSettings.then(async () => {
        const keys = Object.keys(changes);
        if (Object.hasOwn(changes, 'memory')) {
          if (keys.length !== 1) throw new Error('请单独保存助手记忆设置。');
          await memoryControl('/memory/settings', changes.memory);
        } else if (Object.hasOwn(changes, 'memberAccess')) {
          if (keys.length !== 1) throw new Error('请单独保存使用权限。');
          await updateMemberAccess(changes.memberAccess);
        } else if (Object.hasOwn(changes, 'collectionLimits')) {
          if (keys.length !== 1) throw new Error('请单独保存材料收集设置。');
          await updatePreferences(changes);
        } else if (keys.some(key => key === 'taskTimeoutMinutes' || key === 'messageMode')) {
          if (keys.some(key => key !== 'taskTimeoutMinutes' && key !== 'messageMode')) {
            throw new Error('请单独保存任务执行设置。');
          }
          await updatePreferences(changes);
        } else if (keys.some(key => ['persona', 'localNotices', 'noticeSchedule'].includes(key))) {
          if (!keys.every(key => ['persona', 'localNotices', 'noticeSchedule'].includes(key))) throw new Error('请单独保存回复与通知。');
          await updatePreferences(changes);
        } else {
          await updateModelSettings(changes);
        }
        return readSettings();
      });
      savingSettings = update.catch(() => {});
      return { values: await update };
    }
    case opener:
    case historyView: return { opened: true };
    case 'wecom.history.list': return listHistory(args.cursor);
    case 'wecom.history.openThread': return openHistoryThread(args.id);
    case 'wecom.settings.botRead': return { ...await readBotSettings(), ...newCredentialKey(), status: await readBridgeStatus() };
    case 'wecom.settings.botSave': {
      if (savingBot) throw new Error('连接配置正在保存，请稍后再试。');
      savingBot = true;
      try {
        const result = await configureBot({ botId: args.botId, workspace: args.workspace, secret: readSecret(args) });
        await checkCliAuthorization();
        return result;
      } finally {
        savingBot = false;
      }
    }
    default: throw new Error('未知的设置操作。');
  }
}

async function dispatch(method, params) {
  const extension = { 'openai/settings': nativeSettings };
  const capabilities = { tools: {}, resources: {}, extensions: extension };
  switch (method) {
    case 'server/discover': return {
      resultType: 'complete',
      supportedVersions: ['2026-07-28', '2025-11-25'],
      ttlMs: 0,
      cacheScope: 'private',
      _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo },
      capabilities,
    };
    case 'initialize': return { protocolVersion: ['2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28'].includes(params.protocolVersion)
      ? params.protocolVersion : '2025-11-25', serverInfo,
      capabilities: { ...capabilities, experimental: extension } };
    case 'ping': return {};
    case 'tools/list': return { tools };
    case 'resources/list': return { resources: [resource, historyResource] };
    case 'resources/templates/list': return { resourceTemplates: [] };
    case 'resources/read':
      if (params.uri === historyUri) {
        return { contents: [{ ...historyResource, text: await readAppView('history') }] };
      }
      if (params.uri !== resourceUri) throw new Error('找不到设置界面。');
      return { contents: [{ ...resource, text: await readAppView('settings') }] };
    case 'tools/call':
      try {
        const structuredContent = await callTool(params.name, params.arguments ?? {});
        return { content: [], structuredContent };
      } catch (error) {
        const known = typeof error.message === 'string' && /^[\p{Script=Han}]/u.test(error.message);
        return { isError: true, content: [{ type: 'text', text: known ? error.message : '无法更新本机企微配置。' }] };
      }
    default: throw Object.assign(new Error('不支持的 MCP 请求'), { code: -32601 });
  }
}

const rpc = createInterface({ input: process.stdin, crlfDelay: Infinity });
rpc.on('line', async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const { id, method, params = {} } = message;
  const response = { jsonrpc: '2.0', id };
  try { response.result = await dispatch(method, params); }
  catch (error) { response.error = { code: error.code ?? -32603, message: 'MCP 设置请求失败。' }; }
  process.stdout.write(`${JSON.stringify(response)}\n`);
});
