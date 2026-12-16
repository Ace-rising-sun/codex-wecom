import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { memberAccessModes, shouldNotifyLocal } from '../wecom-codex/runtime/model-settings.mjs';

const isDelivery = event => event.type === 'message' || (event.type === 'reply' && event.finish && event.text.includes('\n\n⏱ 耗时：'));
const answer = event => event.text?.replace(/^<think>[\s\S]*?<\/think>\s*/u, '').split('\n\n⏱ 耗时：')[0];

test('local reminders use a half-open daily interval on the host clock', () => {
  const at = (mode, start, end, hour, minute) => shouldNotifyLocal({
    localNotices: true, noticeSchedule: { mode, start, end },
  }, new Date(2026, 0, 6, hour, minute, 59));
  assert.equal(shouldNotifyLocal({ localNotices: false }), false);
  assert.equal(shouldNotifyLocal({ localNotices: true }), true);
  for (const [start, end, times] of [
    ['09:00','18:00', [[8,59,false], [9,0,true], [17,59,true], [18,0,false]]],
    ['22:30','07:15', [[22,29,false], [22,30,true], [0,0,true], [7,14,true], [7,15,false], [12,0,false]]],
  ]) {
    for (const [hour, minute, inside] of times) {
      assert.equal(at('only', start, end, hour, minute), inside);
      assert.equal(at('quiet', start, end, hour, minute), !inside);
    }
  }
});

const sdk = `
  import { EventEmitter } from 'node:events';
  import { createInterface } from 'node:readline';
  import { randomUUID } from 'node:crypto';
  const record = event => console.log(JSON.stringify(event));
  export const generateReqId = () => randomUUID();
  export class WSClient extends EventEmitter {
    connect() {
      createInterface({ input: process.stdin }).on('line', line => this.emit('message', JSON.parse(line)));
      this.emit('authenticated');
      record({ type: 'ready' });
    }
    disconnect() {}
    async replyStream(frame, streamId, text, finish) {
      if (frame.body.msgid === 'cancel-batch' && !finish) await new Promise(resolve => setTimeout(resolve, 500));
      record({ type: 'reply', id: frame.body.msgid, streamId, finish, to: frame.body.chatid ?? frame.body.from.userid, text });
    }
    async sendMessage(to, body) {
      record({ type: 'message', to, text: body.markdown.content });
    }
    async downloadFile(url) {
      record({ type: 'download', url });
      if (url === 'slow-download') await new Promise(resolve => setTimeout(resolve, 500));
      if (url === 'download-fail') throw new Error('fixture download failure');
      if (url.startsWith('bytes:')) return { buffer: Buffer.alloc(Number(url.slice(6))), filename: 'fixture.bin' };
      return { buffer: Buffer.from(url), filename: 'fixture.png' };
    }
    async uploadMedia(data, options) {
      record({ type: 'upload', options, data: data.toString('base64') });
      return { media_id: options.filename };
    }
    async sendMediaMessage(to, kind, media) {
      record({ type: 'media', to, kind, media });
    }
  }
`;

const appServer = `  const { createInterface } = require('node:readline');
  const { randomUUID } = require('node:crypto');
  const { existsSync, writeFileSync } = require('node:fs');
  const { join } = require('node:path');
  const send = value => console.log(JSON.stringify(value));
  const turns = new Map();
  const approvals = new Map();
  createInterface({ input: process.stdin }).on('line', line => {
    const { id, method, params, result } = JSON.parse(line);
    if (id === undefined) return;
    if (!method && approvals.has(id)) {
      const turn = approvals.get(id);
      approvals.delete(id);
      if (turns.has(turn.turnId)) turn.finish('completed', result.decision + ' ' + turn.name);
      return;
    }
    if (method === 'turn/interrupt') {
      const turn = turns.get(params.turnId);
      if (!turn || turn.threadId !== params.threadId) return send({ id, error: { code: -1 } });
      send({ id, result: {} });
      return turn.finish('interrupted');
    }
    if (method === 'turn/steer') {
      const turn = turns.get(params.expectedTurnId);
      const text = params.input[0].text;
      if (!turn || turn.threadId !== params.threadId || text === '轮次刚结束') {
        return send({ id, error: { code: -32600, message: 'no active turn to steer' } });
      }
      if (text === '补充送达不明') return;
      if (text === '补充被拒绝') return send({ id, error: { code: -32603, message: 'rejected' } });
      writeFileSync('last-steer.json', JSON.stringify(params));
      return send({ id, result: { turnId: turn.turnId } });
    }
    if (method === 'thread/start') return send({ id, result: { thread: { id: randomUUID() } } });
    if (method === 'thread/read') return send({ id, result: { thread: { name: '插件设置优化' } } });
    if (method === 'thread/items/list') return send({ id, result: { data: [
      { turnId: 'another-turn', item: { type: 'userMessage', content: [{ type: 'text', text: '另一轮任务' }] } },
      { turnId: params.turnId, item: { type: 'userMessage', content: [{ type: 'text',
        text: '改成通知弹窗 Secret=test-only-value\\n敏感附件详情' }] } },
    ] } });
    if (method !== 'turn/start') return send({ id, result: {} });
    writeFileSync('last-turn-context.json', JSON.stringify(params.additionalContext));
    const { threadId, input } = params;
    writeFileSync('last-turn-input.json', JSON.stringify(input));
    const name = input[0].text;
    const turnId = randomUUID();
    let timer;
    const finish = (status = 'completed', output = threadId + ' ' + name) => {
      clearInterval(timer);
      turns.delete(turnId);
      approvals.delete('approve-' + turnId);
      if (status === 'completed' && name !== 'commentary-only') {
        if (/deliver|整批独立执行/.test(name)) {
          const context = params.additionalContext['wecom-codex-delivery'].value;
          const root = JSON.parse(context.match(/本轮产物目录 (".*?")，/)[1]);
          const artifact = name.split('\\n')[0];
          const image = join(root, artifact + '.png');
          const file = join(root, artifact + '.txt');
          const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');
          writeFileSync(image, png);
          writeFileSync(file, name);
          output += '\\n![图](<' + image + '>)\\n[报告](<' + file + '>)';
        }
        send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'answer-' + turnId, type: 'agentMessage', phase: 'final_answer', text: output } } });
      }
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status } } });
    };
    turns.set(turnId, { threadId, turnId, name, finish });
    send({ id, result: { turn: { id: turnId } } });
    send({ method: 'turn/started', params: { threadId, turn: { id: turnId } } });
    if (name.startsWith('approve-')) {
      const approvalId = 'approve-' + turnId;
      approvals.set(approvalId, turns.get(turnId));
      return send({ id: approvalId, method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId, command: name } });
    }
    if (name === 'commentary-only') {
      send({ method: 'item/started', params: { threadId, turnId, item: { id: 'c-' + turnId, type: 'agentMessage', phase: 'commentary', text: '' } } });
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'c-' + turnId, type: 'agentMessage', text: '这段公开说明不能作为最终正文。' } } });
      return finish();
    }
    if (name.startsWith('hold-stream-')) {
      if (params.summary !== 'auto') throw Error('Public summaries were not requested');
      const context = params.additionalContext['wecom-codex-delivery'].value;
      const root = JSON.parse(context.match(/本轮产物目录 (".*?")，/)[1]);
      send({ method: 'item/reasoning/textDelta', params: { threadId, turnId, itemId: 'r-' + turnId, delta: 'RAW_REASONING_SENTINEL' } });
      send({ method: 'item/started', params: { threadId, turnId, item: { id: 'r-' + turnId, type: 'reasoning', summary: [] } } });
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'r-' + turnId, summaryIndex: 0, delta: '**Reviewing participant snippet**' } });
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'r-' + turnId, type: 'reasoning', summary: ['**Reviewing participant snippet**'] } } });
      send({ method: 'item/started', params: { threadId, turnId, item: { id: 'c-' + turnId, type: 'agentMessage', phase: 'commentary' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'c-' + turnId, delta: '资料已核对：' + name + '\\n\\n已确认库更新与缓存生效是不同阶段。' } });
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'c-' + turnId, type: 'agentMessage', text: '资料已核对：' + name + '\\n\\n已确认库更新与缓存生效是不同阶段。' } } });
      send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'later-' + turnId, type: 'reasoning', summary: ['**Final inspection heading**'] } } });
      send({ method: 'item/started', params: { threadId, turnId, item: { id: 'answer-' + turnId, type: 'agentMessage', phase: 'final_answer', text: '' } } });
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId: 'stale-turn', itemId: 'answer-' + turnId, delta: 'STALE_TURN_SENTINEL' } });
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'answer-' + turnId, delta: '正文提前出现：' + name + '\\n[报告](<' + join(root, name + '.txt') } });
    }
    if (name.startsWith('fail-')) return finish('failed');
    if (!name.startsWith('hold-')) return finish();
    writeFileSync('started-' + name, threadId);
    timer = setInterval(() => {
      if (existsSync('release-' + name)) finish();
    }, 10);
  });
`;

test('enabled groups keep their own Codex threads, memory and delivery', { timeout: 30_000 }, async t => {
  const windows = process.platform === 'win32';
  const home = await realpath(await mkdtemp(join(windows ? tmpdir() : '/tmp', 'wx-test-')));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }));
  const parent = windows ? home : join(home, 'Library', 'Application Support');
  const dataDir = join(parent, 'WeCom Codex');
  const controlKey = 'a'.repeat(64);
  const socketPath = windows
    ? '\\\\.\\pipe\\wecom-codex-' + createHash('sha256').update(dataDir.toLowerCase()).digest('hex').slice(0, 32)
    : join(dataDir, 'control.sock');
  const sdkDir = join(home, 'node_modules', '@wecom', 'aibot-node-sdk');
  const codex = join(home, 'codex.cjs');
  const stateFile = join(dataDir, 'state.json');
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(sdkDir, { recursive: true })]);
  await Promise.all([
    cp(new URL('../wecom-codex/runtime', import.meta.url), join(home, 'package', 'runtime'), { recursive: true }),
    cp(new URL('../wecom-codex/skills', import.meta.url), join(home, 'package', 'skills'), { recursive: true }),
    writeFile(codex, appServer, { mode: 0o700 }),
    writeFile(join(sdkDir, 'package.json'), JSON.stringify({ exports: './index.mjs' })),
    writeFile(join(sdkDir, 'index.mjs'), sdk),
    writeFile(join(home, 'test-clock.mjs'), `
      globalThis.fetch = async () => ({ ok: false, json: async () => ({ errcode: 853006 }) });
      const set = globalThis.setTimeout;
      globalThis.setTimeout = (callback, delay, ...args) =>
        set(callback, delay === 60_000 || delay === 180_000 ? 250 : delay === 15_000 ? 1_000 : delay, ...args);
    `),
    writeFile(join(dataDir, 'config.json'), JSON.stringify({ botId: 'test', secret: 'fixture-only', workspace: home, codex, controlKey })),
    writeFile(stateFile, JSON.stringify({
      botId: 'test', workspace: home, owner: 'paired', thread: 'existing-private', seen: [], notices: [],
    })),
  ]);
  const child = spawn(process.execPath, ['--import', pathToFileURL(join(home, 'test-clock.mjs')).href,
    join(home, 'package', 'runtime', 'bridge.mjs')], {
    env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  const events = [];
  createInterface({ input: child.stdout }).on('line', line => events.push(JSON.parse(line)));

  async function waitFor(predicate) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const event = events.find(predicate);
      if (event) return event;
      if (child.exitCode !== null) break;
      await pause(10);
    }
    assert.fail(`Expected bridge event. Bridge stderr: ${stderr}`);
  }
  function send(id, content, chatId, user = 'paired', fields = {}) {
    const body = { msgid: id, chattype: chatId ? 'group' : 'single', chatid: chatId,
      from: { userid: user }, msgtype: 'text', text: { content }, ...fields };
    child.stdin.write(`${JSON.stringify({ body, headers: { req_id: id } })}\n`);
  }
  async function command(id, content, group, sender = 'paired') {
    send(id, content, group, sender);
    return (await waitFor(event => event.type === 'reply' && event.id === id)).text;
  }
  async function result(id, content, expected, group, sender = 'paired') {
    send(id, content, group, sender);
    const event = await waitFor(item => isDelivery(item) && answer(item).endsWith(` ${expected}`));
    assert.equal(event.to, group ?? sender);
    return answer(event).slice(0, -expected.length - 1);
  }
  const setAccess = mode => writeFile(join(dataDir, 'member-access.json'), JSON.stringify(mode));
  const setPreferences = (persona, localNotices, taskTimeoutMinutes = 0, messageMode, collectionLimits) =>
    writeFile(join(dataDir, 'preferences.json'), JSON.stringify({ persona, localNotices, taskTimeoutMinutes, messageMode, collectionLimits }));
  async function waitStarted(name) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const id = await readFile(join(home, 'started-' + name), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (id) return id;
      await pause(10);
    }
    assert.fail(`Turn ${name} did not start`);
  }
  const release = name => writeFile(join(home, 'release-' + name), '');
  function localControl(path, data = {}) {
    return new Promise((resolve, reject) => {
      const headers = { Connection: 'close', ...(windows ? { Authorization: `Bearer ${controlKey}` } : {}) };
      const client = request({ socketPath, path, method: path === '/status' ? 'GET' : 'POST', headers }, response => {
        let body = '';
        response.setEncoding('utf8').on('data', chunk => { body += chunk; });
        response.once('end', () => resolve(JSON.parse(body)));
      });
      client.once('error', reject); client.end(path === '/status' ? undefined : JSON.stringify(data));
    });
  }
  function hook(turnId, sessionId = 'local-desktop-thread', authenticated = true) {
    return new Promise((resolve, reject) => {
      const headers = windows && authenticated ? { Authorization: `Bearer ${controlKey}` } : {};
      const client = request({ socketPath, path: '/hook', method: 'POST', headers }, response => {
        let body = '';
        response.setEncoding('utf8').on('data', chunk => { body += chunk; });
        response.once('end', () => resolve(JSON.parse(body)));
      });
      client.once('error', reject);
      client.end(JSON.stringify({ hook_event_name: 'Stop', session_id: sessionId, turn_id: turnId, cwd: home }));
    });
  }

  try {
    await waitFor(event => event.type === 'ready');
    const privateHelp = await command('private-help', '/help');
    for (const line of ['/ping　确认机器人在线', '/status　查看当前任务', '/new　下一条任务开启新 Codex 会话',
      '/stop　停止当前聊天', '/collect　开始暂存', '/analyze [问题]　提交暂存材料', '/discard　清空',
      '/file 相对路径　发送工作目录内的文件', '/approve 审批码　批准', '/reject 审批码　拒绝']) {
      assert.ok(privateHelp.includes(line), line);
    }
    assert.doesNotMatch(privateHelp, /\/group-o[nf]/u);
    assert.match(await command('unknown-private', '/unknown'), /发 \/help 查看可用指令/);
    assert.match(await command('disabled-group-help', '@机器人 /help', 'group-a'), /\/group-on　启用本群/);
    if (windows) assert.deepEqual(await hook('no-token', 'local-desktop-thread', false), { error: '本机连接未授权' });
    send('unauthorized-enable', '@机器人 /group-on', 'group-a', 'other');
    assert.match(await command('before', '@机器人 /ping', 'group-a'), /尚未启用/);
    assert.match(await command('enable-a', '@机器人 /group-on', 'group-a'), /本群已启用/);
    const groupHelp = await command('owner-group-help', '@机器人 /help', 'group-a');
    assert.match(groupHelp, /\/group-off　停用本群/u);
    assert.doesNotMatch(groupHelp, /\/(file|approve|reject)/u);
    assert.match(await command('enable-b', '@企微 Codex\u2005/group-on', 'group-b'), /本群已启用/);
    assert.match(await command('ping', '@机器人 /ping', 'group-a'), /pong/);
    send('unauthorized-task', '@机器人 不允许执行', 'group-a', 'other');
    assert.equal(await result('private', '验证私聊', '验证私聊'), 'existing-private');
    send('stop-preparing', 'hold-preparing', undefined, 'paired', { msgtype: 'file', file: { url: 'slow-download' } });
    await waitFor(event => event.type === 'download' && event.url === 'slow-download');
    assert.match(await command('stop-before-turn', '/stop'), /已请求停止/u);
    await waitFor(event => isDelivery(event) && event.id === 'stop-preparing' && answer(event) === '任务已停止。');
    assert.equal((await readdir(home)).includes('started-hold-preparing'), false);
    assert.equal(await result('after-preparing-stop', '准备停止后继续', '准备停止后继续'), 'existing-private');

    assert.match(await command('first-group-stop', '@机器人 hold-first-group', 'group-a'), /正在准备任务|等待本会话前序任务/u);
    const firstGroupThread = await waitStarted('hold-first-group');
    assert.match(await command('first-group-interrupt', '@机器人 /stop', 'group-a'), /已请求停止/u);
    await waitFor(event => isDelivery(event) && event.id === 'first-group-stop' && answer(event) === '任务已停止。');

    const threadA = await result('a-first', '@机器人 验证群 A', '验证群 A', 'group-a');
    const threadB = await result('b-first', '@机器人 验证群 B', '验证群 B', 'group-b');
    assert.equal(threadA, firstGroupThread);
    assert.notEqual(threadA, 'existing-private');
    assert.notEqual(threadA, threadB);
    assert.equal(await result('a-next', '@机器人 继续群 A', '继续群 A', 'group-a'), threadA);
    send('reset-a', '@机器人 /new', 'group-a');
    await waitFor(event => event.type === 'reply' && event.id === 'reset-a' && event.text.includes('新会话'));
    send('a-first-failed', '@机器人 fail-first-turn', 'group-a');
    await waitFor(event => isDelivery(event) && event.id === 'a-first-failed' && answer(event) === 'Codex 本轮执行失败。');
    const failedThread = JSON.parse(await readFile(stateFile)).groups.find(group => group.chatId === 'group-a').thread;
    assert.notEqual(failedThread, threadA);
    assert.equal(await result('a-reset', '@机器人 重开群 A', '重开群 A', 'group-a'), failedThread);
    assert.equal(await result('b-next', '@机器人 继续群 B', '继续群 B', 'group-b'), threadB);
    assert.match(await command('approve-in-group', '@机器人 /approve 123456', 'group-a'), /私聊/);
    assert.match(await command('disable-a', '@机器人 /group-off', 'group-a'), /已关闭/);
    assert.match(await command('after', '@机器人 不再执行', 'group-a'), /尚未启用/);
    assert.equal(await result('private-next', '继续私聊', '继续私聊'), 'existing-private');

    // CLI is unavailable in this fixture. Final-turn media still uses the long connection.
    send('media-private', 'deliver-private');
    send('media-group', '@机器人 deliver-group', 'group-b');
    for (const [name, recipient] of [['deliver-private', 'paired'], ['deliver-group', 'group-b']]) {
      const text = await waitFor(event => isDelivery(event) && event.to === recipient && answer(event).includes(name + '.txt'));
      assert.ok(!text.text.includes(home));
      assert.match(text.text, /⏱ 耗时：/u);
      assert.equal(text.type, 'reply');
      assert.equal(text.id, name === 'deliver-private' ? 'media-private' : 'media-group');
      const stream = events.filter(event => event.type === 'reply' && event.id === text.id);
      assert.ok(stream.some(event => event.finish === false));
      assert.ok(stream.every(event => event.streamId === text.streamId));
      for (const [extension, kind] of [['png', 'image'], ['txt', 'file']]) {
        await waitFor(event => event.type === 'media' && event.to === recipient && event.kind === kind && event.media === name + '.' + extension);
      }
    }
    send('live-private', 'hold-stream-deliver-private');
    send('live-group', '@机器人 hold-stream-deliver-group', 'group-b');
    for (const [id, name, recipient] of [['live-private', 'hold-stream-deliver-private', 'paired'], ['live-group', 'hold-stream-deliver-group', 'group-b']]) {
      const live = await waitFor(event => event.type === 'reply' && event.id === id && !event.finish && event.text.includes('正文提前出现：'));
      assert.equal(live.to, recipient); assert.match(live.text, /^<think>[\s\S]*?<\/think>\n\n正文提前出现：/u);
      assert.ok(live.text.includes('资料已核对：' + name));
      assert.ok(live.text.includes('已确认库更新与缓存生效是不同阶段。'));
      assert.ok(!live.text.includes('Reviewing') && !live.text.includes('Final inspection'));
      assert.ok(events.filter(event => event.type === 'reply' && event.id === id).every(event => !event.text.includes(home)));
      await release(name);
      const final = await waitFor(event => isDelivery(event) && event.id === id);
      assert.ok(final.text.includes('</think>')); assert.ok(final.text.includes('⏱ 耗时：'));
      assert.ok(!answer(final).includes('正文提前出现：'));
      await waitFor(event => event.type === 'media' && event.to === recipient && event.kind === 'file' && event.media === name + '.txt');
    }
    assert.ok(events.every(event => !event.text?.includes('RAW_REASONING_SENTINEL') && !event.text?.includes('STALE_TURN_SENTINEL')));
    send('commentary-only-result', 'commentary-only');
    const onlyProgress = await waitFor(event => isDelivery(event) && event.id === 'commentary-only-result');
    assert.equal(answer(onlyProgress), '本轮已完成。');
    const deliveryContext = JSON.parse(await readFile(join(home, 'last-turn-context.json'), 'utf8'))['wecom-codex-delivery'];
    assert.match(deliveryContext.value, /不调用 wecom-cli/u);
    assert.match(deliveryContext.value, /已有|本轮|Markdown/u);

    await setAccess(memberAccessModes.group);
    const guestHelp = await command('guest-group-help', '@机器人 /help', 'group-b', 'other');
    assert.match(guestHelp, /\/stop　停止自己发起的当前任务/u);
    assert.doesNotMatch(guestHelp, /\/(new|group-off|file|approve|reject)/u);
    send('unauthorized-private', '群权限不能私聊', undefined, 'other');
    assert.match(await command('guest-group-ping', '@机器人 /ping', 'group-b', 'other'), /pong/);
    assert.equal(await result('guest-group', '@机器人 群成员验证任务', '群成员验证任务', 'group-b', 'other'), threadB);
    assert.match(await command('guest-reset-group', '@机器人 /new', 'group-b', 'other'), /只有配对账号/);
    send('unauthorized-disabled-group', '@机器人 未启用的群', 'group-a', 'other');

    await setAccess(memberAccessModes.all);
    const guest = await result('guest-dm', '首位成员私聊', '首位成员私聊', undefined, 'other');
    const second = await result('second-dm', '第二位成员私聊', '第二位成员私聊', undefined, 'second');
    assert.notEqual(guest, 'existing-private');
    assert.notEqual(guest, second);
    assert.equal(await result('guest-dm-next', '私聊续接', '私聊续接', undefined, 'other'), guest);
    assert.match(await command('guest-approve', '/approve 123456', undefined, 'other'), /配对账号/);

    // Private memory is per sender; shared group memory never imports any private entry.
    assert.match(await command('remember-owner', '/remember --always OWNER_PRIVATE_ONLY'), /已记住 M0001/u);
    assert.match(await command('remember-group', '@机器人 /remember --always GROUP_ONLY', 'group-b'), /已记住 M0001/u);
    assert.match(await command('remember-guest', '/remember --always GUEST_PRIVATE_ONLY', undefined, 'other'), /已记住 M0001/u);
    assert.match(await command('guest-group-memory-write', '@机器人 /remember DENIED_GROUP_WRITE', 'group-b', 'other'), /配对账号管理/u);
    await result('recall-owner', '验证本人记忆', '验证本人记忆');
    const readMemoryContext = async () => JSON.parse(await readFile(join(home, 'last-turn-context.json')))['wecom-codex-memory'].value;
    assert.match(await readMemoryContext(), /OWNER_PRIVATE_ONLY/u);
    assert.doesNotMatch(await readMemoryContext(), /GUEST_PRIVATE_ONLY|GROUP_ONLY/u);
    await result('recall-group', '@机器人 验证群记忆', '验证群记忆', 'group-b', 'other');
    assert.match(await readMemoryContext(), /GROUP_ONLY/u);
    assert.doesNotMatch(await readMemoryContext(), /OWNER_PRIVATE_ONLY|GUEST_PRIVATE_ONLY/u);
    await result('recall-guest', '验证成员私聊记忆', '验证成员私聊记忆', undefined, 'other');
    assert.match(await readMemoryContext(), /GUEST_PRIVATE_ONLY/u);
    assert.doesNotMatch(await readMemoryContext(), /OWNER_PRIVATE_ONLY|GROUP_ONLY/u);

    await command('freeze-memory', 'hold-memory-freeze'); await waitStarted('hold-memory-freeze');
    assert.match(await command('edit-during-task', '/memory update M0001 OWNER_UPDATED'), /已更新/u);
    assert.match(await command('used-during-task', '/memory used'), /OWNER_PRIVATE_ONLY/u);
    await release('hold-memory-freeze');
    await waitFor(event => isDelivery(event) && answer(event)?.endsWith('hold-memory-freeze'));
    await result('updated-memory', '更新后新一轮', '更新后新一轮');
    assert.match(await readMemoryContext(), /OWNER_UPDATED/u);
    assert.match(await command('forget-owner', '/forget M0001'), /已删除/u);
    await result('deleted-memory', '删除后新一轮', '删除后新一轮');
    assert.doesNotMatch(await readMemoryContext(), /OWNER_PRIVATE_ONLY|OWNER_UPDATED/u);

    send('voice-memory', '', undefined, 'paired', { msgtype: 'voice', voice: { content: '记住：VOICE_NOT_YET_SAVED' } });
    const pendingVoice = (await waitFor(event => event.type === 'reply' && event.id === 'voice-memory')).text;
    const code = pendingVoice.match(/\/memory confirm (\d{6})/u)[1];
    assert.doesNotMatch(await command('voice-before-confirm', '/memory list'), /VOICE_NOT_YET_SAVED/u);
    assert.match(await command('foreign-voice-confirm', '/memory confirm ' + code, undefined, 'other'), /无效或已过期/u);
    assert.match(await command('voice-confirm', '/memory confirm ' + code), /已记住/u);
    const ownerMemory = await localControl('/memory/list');
    assert.ok(ownerMemory.entries.some(entry => entry.text === 'VOICE_NOT_YET_SAVED'));
    assert.equal(ownerMemory.contexts.length, 2); // Owner private + enabled group, never other members' private memory.
    const groupContext = ownerMemory.contexts.find(context => context.group);
    const exported = await localControl('/memory/export', { contextKey: ownerMemory.contextKey });
    const wrongRestore = await localControl('/memory/change', { contextKey: groupContext.key, expectedWorkspace: ownerMemory.scope,
      requestId: randomUUID(), action: 'restore', document: exported.text });
    assert.match(wrongRestore.error, /账号不匹配/u);
    const stale = await localControl('/memory/change', { contextKey: ownerMemory.contextKey, expectedWorkspace: 'workspace:' + '0'.repeat(64),
      requestId: randomUUID(), action: 'add', text: 'STALE_FORM' });
    assert.match(stale.error, /表单已变化/u);
    const originalMemoryDirectory = (await localControl('/memory/settings', {})).memory.directory;
    for (const reserved of [home, dataDir, join(dataDir, 'tasks'), join(dataDir, 'tasks', 'memory'), join(dataDir, 'attachments'), join(dataDir, 'package')]) {
      assert.match((await localControl('/memory/settings', { directory: reserved })).error, /插件运行数据/u);
      assert.equal(JSON.parse(await readFile(join(dataDir, 'preferences.json'))).memory.directory, originalMemoryDirectory);
    }
    const migrated = join(home, 'private-memory');
    assert.ok((await localControl('/memory/settings', { directory: migrated })).memory);
    assert.equal((await localControl('/memory/list')).entries.length, ownerMemory.entries.length);
    send('protected-memory-file', '/file private-memory/' + ownerMemory.contextKey + '.json');
    assert.match((await waitFor(event => event.type === 'reply' && event.id === 'protected-memory-file')).text, /不可读|可交付范围/u);
    send('export-memory', '/memory export json');
    await waitFor(event => event.type === 'media' && event.to === 'paired' && event.media === 'wecom-memory.json');

    // An independent chat starts immediately. The same chat and the third chat remain queued.
    assert.match(await command('parallel-private', 'hold-private'), /正在准备任务|等待本会话前序任务/);
    assert.equal(await waitStarted('hold-private'), 'existing-private');
    assert.match(await command('parallel-group', '@机器人 hold-group', 'group-b'), /正在准备任务|等待本会话前序任务/);
    assert.equal(await waitStarted('hold-group'), threadB);
    assert.match(await command('same-group-next', '@机器人 同群下一条', 'group-b'), /正在准备任务|等待本会话前序任务/);
    send('third-chat', '第三个会话', undefined, 'second');
    assert.match(await command('third-chat-status', '/status', undefined, 'second'), /空闲，等待任务 1 个/);
    assert.ok(events.every(event => !event.text?.endsWith('同群下一条') && !event.text?.endsWith('第三个会话')));
    assert.match(await command('group-stop', '@机器人 /stop', 'group-b'), /已请求停止/);
    await waitFor(event => isDelivery(event) && event.to === 'group-b' && answer(event) === '任务已停止。');
    await waitFor(event => isDelivery(event) && event.to === 'group-b' && answer(event).endsWith('同群下一条'));
    await waitFor(event => isDelivery(event) && event.to === 'second' && answer(event).endsWith('第三个会话'));
    assert.match(await command('private-still-running', '/status'), /本会话正在运行/);
    await release('hold-private');
    await waitFor(event => isDelivery(event) && event.to === 'paired' && answer(event).endsWith('hold-private'));

    // Approval codes stay bound to their own turns even when both are waiting for approval.
    send('private-approval', 'approve-private');
    send('group-approval', '@机器人 approve-group', 'group-b');
    const codeFor = async name => {
      const event = await waitFor(item => isDelivery(item) && item.to === 'paired' &&
        item.text.includes('等待批准') && item.text.includes(name));
      return event.text.match(/\/approve (\d{6})/u)[1];
    };
    const [privateCode, groupCode] = await Promise.all([codeFor('approve-private'), codeFor('approve-group')]);
    assert.notEqual(privateCode, groupCode);
    assert.match(await command('decline-group', '/reject ' + groupCode), /已记录/);
    await waitFor(event => isDelivery(event) && event.to === 'group-b' && answer(event) === 'decline approve-group');
    assert.match(await command('approve-private', '/approve ' + privateCode), /已记录/);
    await waitFor(event => isDelivery(event) && event.to === 'paired' && answer(event) === 'accept approve-private');

    // Only future turns use a new limit; a timed-out group leaves the unlimited private turn running.
    const ordinary = { style: 'default', instructions: '' };
    assert.match(await command('no-limit', 'hold-unlimited'), /正在准备任务|等待本会话前序任务/);
    await waitStarted('hold-unlimited');
    await setPreferences(ordinary, true, 1);
    send('limited', '@机器人 hold-limited', 'group-b');
    await waitStarted('hold-limited');
    await waitFor(event => isDelivery(event) && event.to === 'group-b' &&
      answer(event) === '本轮达到设置的 1 分钟执行时限，已停止。');
    assert.match(await command('unlimited-still-running', '/status'), /本会话正在运行/);
    await release('hold-unlimited');
    await waitFor(event => isDelivery(event) && event.to === 'paired' && answer(event).endsWith('hold-unlimited'));
    await setPreferences(ordinary, true);

    assert.match(await command('occupy-private', 'hold-revoke-owner'), /正在准备任务|等待本会话前序任务/);
    assert.match(await command('occupy-second', 'hold-revoke-second', undefined, 'second'), /正在准备任务|等待本会话前序任务/);
    await Promise.all([waitStarted('hold-revoke-owner'), waitStarted('hold-revoke-second')]);
    assert.match(await command('queued-guest', '@机器人 排队时被收回权限', 'group-b', 'other'), /正在准备任务|等待本会话前序任务/);
    await setAccess(memberAccessModes.owner);
    await Promise.all([release('hold-revoke-owner'), release('hold-revoke-second')]);
    send('unauthorized-revoked-group', '@机器人 权限收回后群聊', 'group-b', 'other');
    send('unauthorized-revoked-dm', '权限收回后私聊', undefined, 'other');
    assert.equal(await result('owner-still-allowed', '本人权限仍有效', '本人权限仍有效'), 'existing-private');

    const saved = JSON.parse(await readFile(stateFile, 'utf8'));
    assert.equal(saved.thread, 'existing-private');
    assert.deepEqual(saved.groups, [{ chatId: 'group-b', thread: threadB }]);
    assert.deepEqual(saved.direct, [{ userId: 'other', thread: guest }, { userId: 'second', thread: second }]);
    assert.ok(events.every(event => !event.id?.startsWith('unauthorized') && !event.text?.includes('不允许执行')));
    assert.ok(events.every(event => !event.text?.includes('排队时被收回权限')));

    // Materials wait for a submit command, including forwarded images. A group member sees only their own draft.
    await setPreferences(ordinary, true);
    const beforeCancelledBatch = (await readdir(join(dataDir, 'attachments'))).sort();
    assert.match(await command('collect-inflight', '/collect'), /已开始收集/);
    send('collect-slow-file', '', undefined, 'paired', { msgtype: 'file', file: { url: 'slow-download' } });
    await waitFor(event => event.type === 'download' && event.url === 'slow-download' && events.filter(e => e.type === 'download' && e.url === 'slow-download').length > 1);
    assert.equal((await localControl('/status')).active, true);
    await waitFor(event => event.type === 'reply' && event.id === 'collect-slow-file');
    assert.equal((await localControl('/status')).collectedMessages, 1);
    send('cancel-batch', '/analyze hold-cancelled-batch');
    assert.match(await command('cancel-batch-stop', '/stop'), /已请求停止/u);
    await waitFor(event => isDelivery(event) && event.id === 'cancel-batch' && answer(event) === '任务已停止。');
    assert.equal((await readdir(home)).includes('started-hold-cancelled-batch'), false);
    for (let attempt = 0; attempt < 200 && (await localControl('/status')).active; attempt++) await pause(10);
    assert.deepEqual((await readdir(join(dataDir, 'attachments'))).sort(), beforeCancelledBatch);
    assert.match(await command('collect-begin', '/collect'), /已开始收集/);
    assert.match(await command('collect-text', '执行记录中有重复节点'), /已收集 1 条/);
    send('collect-image', '', undefined, 'paired', { msgtype: 'image', image: { url: 'image-fixture' } });
    const imageReply = await waitFor(event => event.type === 'reply' && event.id === 'collect-image');
    assert.match(imageReply.text, /已收集 2 条/);
    assert.equal(events.filter(event => event.type === 'download' && event.url === 'image-fixture').length, 1);
    assert.match(await command('collect-status', '/status'), /空闲，等待任务 0 个。你有 2 条/);
    assert.ok(events.every(event => !isDelivery(event) || !answer(event).includes('执行记录中有重复节点')));
    assert.equal((await localControl('/status')).collectedMessages, 2);
    assert.match(await command('collect-submit', '/analyze 判断是否重复执行'), /正在准备任务|等待本会话前序任务/);
    await waitFor(event => isDelivery(event) && event.to === 'paired' && answer(event).includes('判断是否重复执行'));
    const batch = JSON.parse(await readFile(join(home, 'last-turn-input.json'), 'utf8'));
    assert.equal(batch.length, 3);
    assert.match(batch[0].text, /^判断是否重复执行/);
    assert.deepEqual(batch[1], { type: 'text', text: '执行记录中有重复节点' });
    assert.equal(batch[2].type, 'localImage');
    assert.equal(await readFile(batch[2].path, 'utf8'), 'image-fixture');
    assert.equal(events.filter(event => event.type === 'download' && event.url === 'image-fixture').length, 1);
    assert.match(await command('collect-resubmit', '/analyze'), /没有待分析的材料/);
    assert.equal((await localControl('/status')).collectedMessages, 0);

    // Default collection passes the old 12-message boundary and accepts more than four attachments.
    assert.match(await command('long-collect', '/collect'), /消息条数不限/u);
    for (let i = 1; i <= 14; i++) assert.match(await command('long-' + i, 'long-material-' + i), new RegExp('已收集 ' + i + ' 条'));
    for (let i = 1; i <= 5; i++) {
      send('five-files-' + i, '', undefined, 'paired', { msgtype: 'file', file: { url: 'bytes:' + i } });
      assert.match((await waitFor(event => event.type === 'reply' && event.id === 'five-files-' + i)).text,
        new RegExp('已收集 ' + (14 + i) + ' 条'));
    }
    assert.match(await command('long-submit', '/analyze 长材料提交'), /正在准备任务|等待本会话前序任务/u);
    await waitFor(event => isDelivery(event) && answer(event)?.includes('长材料提交'));
    const longBatch = JSON.parse(await readFile(join(home, 'last-turn-input.json')));
    assert.equal(longBatch.length, 20);

    const small = { maxMessages: 5, maxAttachments: 2, maxTextChars: 100, maxAttachmentMiB: 1 };
    await setPreferences(ordinary, true, 0, undefined, small);
    await command('limit-begin', '/collect');
    for (let i = 1; i <= 4; i++) {
      const text = await command('limit-' + i, '短材料' + i);
      if (i === 4) assert.match(text, /接近消息条数上限/u);
    }
    assert.match(await command('limit-five', '第五条'), /已达到消息条数上限/u);
    assert.match(await command('limit-six', '未接收的第六条'), /未收集本条「未接收的第六条」.*已保留前 5 条/u);
    // Raising the setting applies immediately to the same batch.
    await setPreferences(ordinary, true, 0, undefined, { ...small, maxMessages: 10 });
    assert.match(await command('limit-six-retry', '重发第六条'), /已收集 6 条/u);
    await command('limit-discard', '/discard');

    await setPreferences(ordinary, true, 0, undefined, { ...small, maxMessages: 0, maxTextChars: 10 });
    await command('text-begin', '/collect');
    assert.match(await command('text-8', '一二三四五六七八'), /接近文本字符数上限/u);
    assert.match(await command('text-rejected', '九十十一'), /未收集本条.*文本超过 10 字符.*已保留前 1 条/u);
    // Lowering a limit keeps previously accepted material submit-able.
    await setPreferences(ordinary, true, 0, undefined, { ...small, maxTextChars: 5 });
    await command('text-lower-submit', '/analyze 已收材料仍可提交');
    await waitFor(event => isDelivery(event) && answer(event)?.includes('已收材料仍可提交'));

    await setPreferences(ordinary, true, 0, undefined, small);
    const filesBeforeBatch = await readdir(join(dataDir, 'attachments'));
    await command('bytes-begin', '/collect');
    send('bytes-first', '', undefined, 'paired', { msgtype: 'file', file: { url: 'bytes:900000' } });
    assert.match((await waitFor(event => event.type === 'reply' && event.id === 'bytes-first')).text, /接近附件总量上限/u);
    send('bytes-second', '附带的文字也不能单独收集', undefined, 'paired', {
      msgtype: 'mixed', mixed: { msg_item: [{ msgtype: 'image', image: { url: 'bytes:200000' } }] },
    });
    assert.match((await waitFor(event => event.type === 'reply' && event.id === 'bytes-second')).text,
      /未收集本条.*附件总量超过本批剩余容量.*已保留前 1 条/u);
    send('bytes-fail', '', undefined, 'paired', { msgtype: 'file', file: { url: 'download-fail' } });
    assert.match((await waitFor(event => event.type === 'reply' && event.id === 'bytes-fail')).text, /本条文字和附件均未加入/u);
    send('oversized-file', '', undefined, 'paired', { msgtype: 'file', file: { url: 'bytes:20971521' } });
    assert.match((await waitFor(event => event.type === 'reply' && event.id === 'oversized-file')).text,
      /未收集本条.*单个附件超过 20 MiB.*已保留前 1 条/u);
    assert.match(await command('bytes-status', '/status'), /你有 1 条材料.*1 个附件/u);
    await command('bytes-discard', '/discard');
    assert.deepEqual(await readdir(join(dataDir, 'attachments')), filesBeforeBatch);
    const stored = await readdir(join(dataDir, 'attachments'));
    await command('atomic-begin', '/collect');
    send('atomic-media', '混合消息不能只收其中一部分', undefined, 'paired', {
      msgtype: 'mixed', mixed: { msg_item: [
        { msgtype: 'image', image: { url: 'bytes:1000' } },
        { msgtype: 'image', image: { url: 'bytes:2000000' } },
      ] },
    });
    assert.match((await waitFor(event => event.type === 'reply' && event.id === 'atomic-media')).text, /未收集本条.*已保留前 0 条/u);
    assert.deepEqual(await readdir(join(dataDir, 'attachments')), stored);
    await command('atomic-discard', '/discard');
    await setPreferences(ordinary, true);

    await setAccess(memberAccessModes.group);
    assert.match(await command('owner-draft-start', '@机器人 /collect', 'group-b'), /已开始收集/);
    assert.match(await command('owner-draft', '@机器人 本人材料', 'group-b'), /已收集 1 条/);
    assert.match(await command('guest-submit-empty', '@机器人 /analyze', 'group-b', 'other'), /没有待分析的材料/);
    assert.match(await command('guest-draft-start', '@机器人 /collect', 'group-b', 'other'), /已开始收集/);
    assert.match(await command('guest-draft', '@机器人 他人材料', 'group-b', 'other'), /已收集 1 条/);
    assert.match(await command('guest-discard', '@机器人 /discard', 'group-b', 'other'), /已清空/);
    assert.match(await command('owner-draft-remains', '@机器人 /status', 'group-b'), /你有 1 条/);
    assert.match(await command('owner-draft-discard', '@机器人 /discard', 'group-b'), /已清空/);

    await setPreferences(ordinary, true, 0, 'steer');
    assert.match(await command('steer-active', '@机器人 hold-steer-group', 'group-b'), /正在准备任务|等待本会话前序任务/);
    assert.match(await command('steer-text', '@机器人 先看登录模块', 'group-b'), /已补充到/);
    const steerPath = join(home, 'last-steer.json');
    const firstSteer = JSON.parse(await readFile(steerPath, 'utf8'));
    assert.equal(firstSteer.threadId, threadB);
    assert.equal(firstSteer.clientUserMessageId, 'steer-text');
    assert.deepEqual(firstSteer.input, [{ type: 'text', text: '先看登录模块' }]);
    send('steer-image', '', 'group-b', 'paired', { msgtype: 'image', image: { url: 'steer-image-fixture' } });
    const steerImageReply = await waitFor(event => event.type === 'reply' && event.id === 'steer-image');
    assert.match(steerImageReply.text, /已补充到/);
    const secondSteer = JSON.parse(await readFile(steerPath, 'utf8'));
    assert.equal(secondSteer.expectedTurnId, firstSteer.expectedTurnId);
    assert.equal(secondSteer.input[0].type, 'localImage');
    assert.equal(await readFile(secondSteer.input[0].path, 'utf8'), 'steer-image-fixture');
    assert.match(await command('steer-rejected', '@机器人 补充被拒绝', 'group-b'), /本轮未接收/);
    assert.match(await command('steer-unknown', '@机器人 补充送达不明', 'group-b'), /暂未确认补充是否送达/);
    assert.match(await command('steer-after-completion', '@机器人 轮次刚结束', 'group-b'), /正在准备任务|等待本会话前序任务/);
    assert.match(await command('other-queues', '@机器人 别人的任务排队', 'group-b', 'other'), /正在准备任务|等待本会话前序任务/);
    assert.match(await command('collect-during-steer', '@机器人 /collect', 'group-b'), /已开始收集/);
    assert.match(await command('batch-material', '@机器人 第二轮材料', 'group-b'), /已收集 1 条/);
    assert.match(await command('batch-submit', '@机器人 /analyze 整批独立执行', 'group-b'), /正在准备任务|等待本会话前序任务/);
    assert.match(await command('steer-after-batch', '@机器人 排在整批后面', 'group-b'), /正在准备任务|等待本会话前序任务/);
    assert.match(await command('steer-status', '@机器人 /status', 'group-b'), /正在运行，等待任务 4 个/);
    assert.equal(JSON.parse(await readFile(steerPath, 'utf8')).clientUserMessageId, 'steer-image');
    await release('hold-steer-group');
    let previousEvent = -1;
    for (const text of ['hold-steer-group', '轮次刚结束', '别人的任务排队', '整批独立执行', '排在整批后面']) {
      const event = await waitFor(entry => isDelivery(entry) && entry.to === 'group-b' && answer(entry).includes(text));
      assert.ok(events.indexOf(event) > previousEvent);
      previousEvent = events.indexOf(event);
    }
    await waitFor(event => event.type === 'media' && event.to === 'group-b' && event.media === '整批独立执行.txt');
    assert.ok(events.every(event => !isDelivery(event) || !/补充被拒绝|补充送达不明/u.test(answer(event))));
    await setAccess(memberAccessModes.owner);

    // Steering completion delivers the same turn's results; stopping does not publish unfinished outputs.
    assert.match(await command('deliver-steer-start', 'hold-deliver-steer'), /正在准备任务|等待本会话前序任务/u);
    await waitStarted('hold-deliver-steer');
    assert.match(await command('deliver-steer-note', '补充报告内容'), /已补充到/u);
    await release('hold-deliver-steer');
    await waitFor(event => event.type === 'media' && event.to === 'paired' && event.media === 'hold-deliver-steer.txt');
    assert.match(await command('deliver-stop-start', 'hold-deliver-stop'), /正在准备任务|等待本会话前序任务/u);
    await waitStarted('hold-deliver-stop');
    assert.match(await command('deliver-stop', '/stop'), /已请求停止/u);
    await waitFor(event => isDelivery(event) && event.to === 'paired' && answer(event) === '任务已停止。');
    assert.ok(!events.some(event => event.type === 'media' && event.media.startsWith('hold-deliver-stop')));

    const persona = { style: 'custom', instructions: '称呼我为搭档' };
    await setPreferences(persona, false);
    assert.deepEqual(await hook('local-with-notices-disabled'), {});
    assert.equal(await result('persona-next', '人设下一轮生效', '人设下一轮生效'), 'existing-private');
    const context = JSON.parse(await readFile(join(home, 'last-turn-context.json'), 'utf8'))['wecom-codex-persona'];
    assert.equal(context.kind, 'application');
    assert.match(context.value, /称呼我为搭档/);
    const time = date => [date.getHours(), date.getMinutes()].map(n => String(n).padStart(2, '0')).join(':');
    await writeFile(join(dataDir, 'preferences.json'), JSON.stringify({ persona, localNotices: true,
      noticeSchedule: { mode: 'quiet', start: time(new Date(Date.now() - 3600000)), end: time(new Date(Date.now() + 3600000)) } }));
    assert.deepEqual(await hook('quiet-turn'), {});
    assert.equal(await result('during-quiet', '免打扰时正常回复', '免打扰时正常回复'), 'existing-private');
    await setPreferences({ style: 'default', instructions: '' }, true);
    const duplicate = await Promise.all([hook('local-one'), hook('local-one')]);
    assert.equal(duplicate.filter(response => response.queued).length, 1);
    const notice = await waitFor(event => isDelivery(event) && answer(event).includes('Codex 已回复'));
    assert.equal(notice.to, 'paired');
    assert.match(notice.text, /插件设置优化\*\*\n本轮任务　改成通知弹窗 Secret=（已隐藏）\n工作区/u);
    assert.doesNotMatch(notice.text, /另一轮任务|test-only-value|敏感附件详情/);
    assert.deepEqual(await hook('local-one'), {});
    assert.deepEqual(await hook('wecom-turn', 'existing-private'), {});
  } finally {
    child.kill();
    await exited;
  }
});
