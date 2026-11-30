import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { attachmentLinks, deliveryContext, MediaDelivery } from '../wecom-codex/runtime/media.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'wecom-media-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const privateDirectory = join(root, 'private');
  const outputDirectory = join(privateDirectory, 'tasks', 'current', 'files');
  await mkdir(outputDirectory, { recursive: true });
  const calls = [];
  const client = {
    async uploadMedia(data, options) {
      calls.push({ stage: 'upload', options, data: data.toString('base64') });
      return { media_id: options.filename };
    },
    async sendMediaMessage(to, type, id) { calls.push({ stage: 'send', to, type, id }); },
  };
  const options = { workspace: root, privateDirectory, outputDirectory, inputs: new Set(),
    journal: join(privateDirectory, 'tasks', 'current', 'delivery.json'), client, recipient: 'original-group', maySend: async () => true };
  return { root, calls, options, delivery: new MediaDelivery(options),
    item: path => ({ path, name: basename(path) }) };
}

test('only real delivery links outside code examples become attachments', () => {
  const workspace = join(tmpdir(), 'workspace');
  const image = join(workspace, '图 (版本一).png');
  const document = join(workspace, 'report with spaces.txt');
  const input = [
    `结果 ![图](<${image}>) 和 [报告](${encodeURI(document)} "标题")。`,
    `[同一个文件](${pathToFileURL(document)})`,
    '`[代码示例](./example.txt)`',
    '```markdown', '[伪成果](./secret.txt)', '```',
    '    [缩进代码](./indented.txt)',
    '[官网](https://example.com/report.pdf)', '[源码](./source.mjs:42)', '[锚点](#section)',
  ].join('\n');
  const parsed = attachmentLinks(input, workspace);
  assert.deepEqual(parsed.attachments.map(item => item.path), [image, document, document]);
  assert.ok(parsed.text.includes('「图 (版本一).png」'));
  assert.ok(!parsed.text.includes(image));
  assert.match(parsed.text, /\[代码示例\]\(\.\/example.txt\)/u);
  assert.match(parsed.text, /https:\/\/example.com/u);
  assert.equal(attachmentLinks('[嵌套](./report(v2).pdf)', workspace).attachments[0].path, join(workspace, 'report(v2).pdf'));
  assert.equal(attachmentLinks('[损坏](<./unfinished.txt>', workspace).attachments.length, 0);
  assert.match(deliveryContext(workspace), /CLI 报错仅代表对应办公接口失败/u);
});

test('current task outputs and inputs are allowed; credentials, other tasks and escape paths are blocked', async t => {
  const { root, options, delivery } = await fixture(t);
  const good = join(options.outputDirectory, 'report.txt');
  const input = join(options.privateDirectory, 'attachments', 'current.txt');
  await mkdir(join(options.privateDirectory, 'attachments'));
  await Promise.all([writeFile(good, 'report'), writeFile(input, 'input'),
    writeFile(join(root, '.env'), 'fixture'), writeFile(join(options.privateDirectory, 'config.json'), 'fixture')]);
  options.inputs.add(input);
  assert.equal((await delivery.read(good)).buffer.toString(), 'report');
  assert.equal((await delivery.read(input)).buffer.toString(), 'input');
  const other = join(options.privateDirectory, 'attachments', 'other.txt');
  await writeFile(other, 'other task');
  for (const path of [join(root, '.env'), join(options.privateDirectory, 'config.json'), other]) {
    await assert.rejects(delivery.read(path), /可交付范围/u);
  }
  const ssh = join(root, '.ssh');
  await mkdir(ssh);
  await writeFile(join(ssh, 'notes.txt'), 'private');
  await assert.rejects(delivery.read(join(ssh, 'notes.txt')), /可交付范围/u);
  const hard = join(root, 'alias.txt');
  await link(good, hard);
  await assert.rejects(delivery.read(hard), /硬链接/u);
  if (process.platform !== 'win32') {
    const alias = join(root, 'alias-config.txt');
    await symlink(join(options.privateDirectory, 'config.json'), alias);
    await assert.rejects(delivery.read(alias), /可交付范围/u);
    const external = await mkdtemp(join(tmpdir(), 'wecom-external-'));
    t.after(() => rm(external, { recursive: true, force: true }));
    await writeFile(join(external, 'outside.txt'), 'outside');
    await symlink(external, join(root, 'escape'));
    await assert.rejects(delivery.read(join(root, 'escape', 'outside.txt')), /可交付范围/u);
  }
  const large = join(root, 'large.txt');
  await writeFile(large, '');
  await truncate(large, 20 * 1024 * 1024 + 1);
  await assert.rejects(delivery.read(large), /20 MiB/u);
  await writeFile(join(root, 'bad.png'), 'not an image');
  await assert.rejects(delivery.read(join(root, 'bad.png')), /图片格式/u);
  if (process.platform !== 'win32') {
    await rename(options.outputDirectory, options.outputDirectory + '-original');
    await symlink(root, options.outputDirectory);
    await assert.rejects(delivery.read(join(options.outputDirectory, 'bad.png')), /目录.*变化/u);
  }
});

test('attachment count and image size bounds retain supported delivery types', async t => {
  const { root, options, calls, delivery, item } = await fixture(t);
  const paths = Array.from({ length: 11 }, (_, i) => join(root, i + '.txt'));
  await Promise.all(paths.map(path => writeFile(path, basename(path))));
  assert.match((await delivery.send(paths.map(item)))[0], /超过 10 个附件/u);
  assert.equal(calls.filter(call => call.stage === 'send').length, 10);
  const image = join(options.outputDirectory, 'large.png');
  const largePng = Buffer.alloc(10 * 1024 * 1024 + 1);
  png.copy(largePng);
  await writeFile(image, largePng);
  assert.equal((await delivery.read(image)).type, 'file');
});

test('long-connection image and file delivery deduplicates content and persists receipts', async t => {
  const { root, calls, options, delivery, item } = await fixture(t);
  const image = join(root, 'chart.png');
  const copy = join(root, 'duplicate.png');
  const report = join(root, 'report.pdf');
  await Promise.all([writeFile(image, png), writeFile(copy, png), writeFile(report, '%PDF-fixture')]);
  assert.deepEqual(await delivery.send([item(image), item(image), item(copy), item(report)]), []);
  assert.deepEqual(calls.filter(call => call.stage === 'send'), [
    { stage: 'send', to: 'original-group', type: 'image', id: 'chart.png' },
    { stage: 'send', to: 'original-group', type: 'file', id: 'report.pdf' },
  ]);
  const records = JSON.parse(await readFile(options.journal, 'utf8'));
  assert.deepEqual(records.map(record => record.status), ['sent', 'sent']);
  await new MediaDelivery(options).send([item(image), item(report)]);
  assert.equal(calls.length, 4);
});

test('partial failures distinguish upload, rejection and unknown receipt without retrying sends', async t => {
  const { root, calls, options, delivery, item } = await fixture(t);
  const originalUpload = options.client.uploadMedia;
  options.client.uploadMedia = async (data, args) => {
    if (args.filename === 'upload.txt') throw new Error('upload fixture');
    return originalUpload(data, args);
  };
  options.client.sendMediaMessage = async (to, type, id) => {
    calls.push({ stage: 'send', to, type, id });
    if (id === 'rejected.txt') throw { errcode: 846001, errmsg: 'fixture rejection' };
    if (id === 'unknown.txt') throw new Error('Reply ack timeout');
  };
  const paths = ['upload.txt', 'rejected.txt', 'unknown.txt', 'success.txt'].map(name => join(root, name));
  await Promise.all(paths.map(path => writeFile(path, basename(path))));
  const failures = await delivery.send(paths.map(item));
  assert.equal(failures.length, 3);
  assert.match(failures[0], /素材上传失败/u);
  assert.match(failures[1], /企微拒绝/u);
  assert.match(failures[2], /回执未确认.*未自动重发/u);
  assert.deepEqual(JSON.parse(await readFile(options.journal, 'utf8')).map(record => record.status),
    ['upload_failed', 'rejected', 'receipt_unknown', 'sent']);
  await delivery.send(paths.map(item));
  assert.equal(calls.filter(call => call.stage === 'send').length, 3);
});

test('revocation or stop during upload prevents the send and all remaining attachments', async t => {
  const { root, calls, options, delivery, item } = await fixture(t);
  let allowed = true;
  options.client.uploadMedia = async () => { allowed = false; return { media_id: 'fixture' }; };
  delivery.maySend = async () => allowed;
  const paths = ['first.txt', 'second.txt'].map(name => join(root, name));
  await Promise.all(paths.map(path => writeFile(path, basename(path))));
  await delivery.send(paths.map(item));
  assert.equal(calls.length, 0);
  assert.equal(JSON.parse(await readFile(options.journal, 'utf8'))[0].status, 'cancelled');
});

test('concurrent tasks retain their own recipients, outputs and journals', async t => {
  const first = await fixture(t);
  const second = await fixture(t);
  second.options.recipient = 'original-private';
  const image = join(first.options.outputDirectory, 'first.png');
  const report = join(second.options.outputDirectory, 'second.txt');
  await Promise.all([writeFile(image, png), writeFile(report, 'private report')]);
  await Promise.all([
    first.delivery.send([first.item(image)]),
    new MediaDelivery(second.options).send([second.item(report)]),
  ]);
  assert.equal(first.calls.find(call => call.stage === 'send').to, 'original-group');
  assert.equal(second.calls.find(call => call.stage === 'send').to, 'original-private');
  assert.equal(JSON.parse(await readFile(first.options.journal))[0].name, 'first.png');
  assert.equal(JSON.parse(await readFile(second.options.journal))[0].name, 'second.txt');
});
