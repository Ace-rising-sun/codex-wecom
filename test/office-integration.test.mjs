import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { permissionResult } from '../wecom-codex/runtime/office.mjs';

test('empty business responses, denials and transport failures stay distinct', () => {
  assert.equal(permissionResult({items_count:0,has_more:false}, 'items', true), 'available');
  assert.equal(permissionResult({users_count:0}, 'users', true), 'available');
  assert.equal(permissionResult({sessions:[]}, 'sessions', true), 'available');
  assert.equal(permissionResult({errcode:0}, 'docs', true), 'available');
  assert.equal(permissionResult({errcode:850003}, 'docs', false), 'expired');
  assert.equal(permissionResult({errcode:850002}, 'users', false), 'denied');
  assert.equal(permissionResult({errmsg:'850003'}, 'items', false), 'unknown');
  assert.equal(permissionResult(null, 'items', false), 'unknown');
});

async function run(t, program) {
  const home = await mkdtemp(join(tmpdir(), 'office integration-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }));
  const parent = process.platform === 'win32' ? home : join(home, 'Library', 'Application Support');
  const root = join(parent, 'WeCom Codex', 'package');
  await mkdir(join(root, 'runtime'), { recursive: true });
  await cp(new URL('../wecom-codex/skills/', import.meta.url), join(root, 'skills'), { recursive: true });
  await writeFile(join(root, 'runtime', 'cli.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))');
  const runtime = new URL('../wecom-codex/runtime/', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    import { mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
    import { join } from 'node:path';
    import { directory, isWindows, configFile } from '${runtime}local.mjs';
    const runtime = '${runtime}';
    ${program}
  `], { timeout: 30_000, windowsHide: true, stdio: 'pipe',
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, DSH_HOME: join(home, '.dsh') } });
}

test('DSH and command are independent, idempotent and preserve foreign entries', t => run(t, `
  const { changeSharing, sharingStatus } = await import(runtime + 'sharing.mjs');
  const toggle = (kind, enabled) => changeSharing({ kind, enabled });
  const skills = join(process.env.DSH_HOME, 'skills');
  await mkdir(skills, {recursive:true});
  const conflict = join(skills, 'wecomcli-todo');
  await mkdir(conflict);
  assert.throws(() => toggle('dsh', true), /同名/);
  assert.deepEqual(await readdir(skills), ['wecomcli-todo']);
  await rm(conflict, {recursive:true});
  assert.equal(toggle('dsh', true).dsh.count, 15);
  assert.equal(toggle('dsh', true).command.count, 0);
  const files = await readdir(skills);
  assert.equal(files.length, 15);
  for (const name of files) {
    const text = await readFile(join(skills,name),'utf8');
    assert.ok(text.includes('name: ' + name.slice(0,-3)));
    assert.ok(!text.includes('cliHelp:'));
    assert.ok(text.includes(join(directory,'package','skills',name.slice(0,-3),'SKILL.md')));
  }
  const {bin} = toggle('command', true);
  const path = join(bin, isWindows ? 'wecom-cli.cmd' : 'wecom-cli');
  const output = isWindows
    ? execFileSync(process.env.ComSpec, ['/d','/c','wecom-cli.cmd','demo','hello'], {cwd:bin, encoding:'utf8'})
    : execFileSync(path,['demo','hello'],{encoding:'utf8'});
  assert.deepEqual(JSON.parse(output), ['demo','hello']);
  const changed = join(skills, files[0]);
  await writeFile(changed, 'my skill');
  assert.equal(toggle('dsh', false).command.count, 1);
  assert.deepEqual(await readdir(skills), [files[0]]);
  assert.equal(await readFile(changed,'utf8'), 'my skill');
  assert.equal(toggle('command',false).command.count,0);
  await writeFile(path,'my existing CLI');
  assert.throws(() => toggle('command',true), /同名/);
  assert.equal(sharingStatus().command.conflict,true);
  toggle('command',false);
  assert.equal(await readFile(path,'utf8'),'my existing CLI');
`));

test('office monitors share one daily check, never replay an unconfirmed notice, reset on recovery and bot changes', t => run(t, `
  const { officeMonitor, officeStatus } = await import(runtime+'office.mjs');
  await writeFile(configFile, JSON.stringify({botId:'first'}));
  let available = false, online = false, calls = 0, notices = [], checks = 0;
  const options = {
    canNotify: () => online,
    notify: async message => { notices.push(message); throw Error('ack missing'); },
    check: async () => { checks++; return {state:'available'}; },
    query: async (args,key) => {
      calls++;
      if (key === 'sessions') return available ? 'available' : 'expired';
      return key === 'docs' ? 'denied' : 'unknown';
    },
  };
  const monitor = officeMonitor(options);
  await monitor.configure({automatic:true,reminders:true});
  await Promise.all([monitor.check(), monitor.check()]);
  assert.equal(calls,4);
  assert.equal(notices.length,0);
  online = true;
  await monitor.check();
  assert.equal(notices.length,1);
  assert.match(notices[0], /消息会话/);
  assert.doesNotMatch(notices[0], /文档|待办|通讯录/);
  await officeMonitor(options).check(true);
  assert.equal(notices.length,1);
  available = true; await monitor.check(true);
  available = false; await monitor.check(true);
  assert.equal(notices.length,2);
  await monitor.configure({automatic:false,reminders:false});
  const before = calls, previous = checks;
  await monitor.check();
  assert.equal(calls,before);
  assert.equal(checks,previous+1);
  await writeFile(configFile, JSON.stringify({botId:'second'}));
  assert.equal((await officeStatus()).checkedAt,0);
  assert.equal((await officeStatus()).reminders,false);
`));
