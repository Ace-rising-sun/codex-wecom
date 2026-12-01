import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('authorization checks persist CLI outcomes and schedule only one daily probe', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wecom authorization-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }));
  const parent = process.platform === 'win32' ? home : join(home, 'Library', 'Application Support');
  const native = join(parent, 'WeCom Codex', 'package', 'node_modules', '@wecom',
    `cli-${process.platform}-${process.arch}`);
  await mkdir(native, { recursive: true });
  await writeFile(join(native, 'package.json'), '{}');
  const module = new URL('../wecom-codex/runtime/cli.mjs', import.meta.url).href;
  const program = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import fileSystem from 'node:fs/promises';
    import { writeFile, readFile, readdir, utimes } from 'node:fs/promises';
    import { join } from 'node:path';
    const parent = process.platform === 'win32' ? process.env.LOCALAPPDATA : join(process.env.HOME, 'Library', 'Application Support');
    const data = join(parent, 'WeCom Codex');
    const config = join(data, 'config.json');
    await writeFile(config, JSON.stringify({botId:'fixture-robot',secret:'fixture-secret'}));
    let refreshFailure;
    let refreshCalls=0;
    globalThis.fetch=async () => {
      refreshCalls++;
      return {ok:true,json:async()=> refreshFailure ?? {errcode:0, token:'fixture-token'}};
    };
    let failure;
    let calls = 0;
    childProcess.execFile = (_file, args, _options, callback) => {
      setTimeout(() => {

        calls++;
        if (failure) return callback(Object.assign(new Error('external CLI failed'), failure));
        callback(null, { stdout: '{"ok":true}' });
      }, 5);
    };
    syncBuiltinESMExports();
    const {checkCliAuthorization, cliStatus} = await import(${JSON.stringify(module)});
    assert.equal((await checkCliAuthorization({force:true})).state,'available');
    assert.equal(calls,1);
    await checkCliAuthorization();
    assert.equal(calls,1);
    for (const [errcode, expected] of [[853004,'credentials_rejected'],[853005,'credentials_rejected'],
      [853006,'permission_required'],[853007,'permission_required'],[850001,'permission_required']]) {
      failure = { stdout: JSON.stringify({errcode,errmsg:'fixture response'}) };
      assert.equal((await checkCliAuthorization({force:true})).state,expected);
      const saved = await cliStatus();
      assert.equal(saved.health.state,expected);
      assert.ok(saved.health.checkedAt > 0);
    }
    failure = { stdout: '', stderr: 'network unavailable' };
    assert.equal((await checkCliAuthorization({force:true})).state,'check_failed');
    failure = { stdout: '{"errcode":999999,"errmsg":"unrelated text 853004"}' };
    assert.equal((await checkCliAuthorization({force:true})).state,'check_failed');
    failure = undefined;
    const before = calls;
    const outcomes = await Promise.all([
      checkCliAuthorization({force:true}), checkCliAuthorization({force:true}),
    ]);
    assert.equal(calls,before+1);
    assert.deepEqual(outcomes[0],outcomes[1]);
    assert.equal(outcomes[0].state,'available');
    const account = join(data, 'cli-account', 'credentials.enc');
    assert.ok((await readFile(account)).length>28);
    const count=refreshCalls;
    await checkCliAuthorization();
    assert.equal(refreshCalls,count);
    const yesterday=new Date(Date.now()-25*60*60*1000);
    await utimes(account,yesterday,yesterday);
    await writeFile(join(data,'cli-health.json'),JSON.stringify({state:'available',checkedAt:yesterday.getTime()}));
    assert.equal((await checkCliAuthorization()).state,'available');
    assert.equal(refreshCalls,count+1);
    await writeFile(config,JSON.stringify({botId:'another-robot',secret:'another-fixture'}));
    assert.equal((await cliStatus()).authorized,false);
    refreshFailure={errcode:853006};
    assert.equal((await checkCliAuthorization({force:true})).state,'permission_required');
    refreshFailure=undefined;
    assert.equal((await checkCliAuthorization({force:true})).state,'available');
    assert.equal((await cliStatus()).authorized,true);
    const keyFile=join(data,'cli-account','.encryption_key');
    for (const corrupt of ['credentials','key']) {
      const invalid=Buffer.from(corrupt==='key'?'invalid key':'broken credential');
      const damaged=corrupt==='key'?keyFile:account;
      await writeFile(damaged,invalid);
      const originalKey=await readFile(keyFile);
      const originalCredentials=await readFile(account);
      const oldFiles=new Set(await readdir(join(data,'cli-account')));
      assert.equal((await cliStatus()).authorized,false);
      refreshFailure={errcode:853006};
      assert.equal((await checkCliAuthorization({force:true})).state,'permission_required');
      assert.ok((await readFile(keyFile)).equals(originalKey));
      assert.ok((await readFile(account)).equals(originalCredentials));
      assert.deepEqual(new Set(await readdir(join(data,'cli-account'))),oldFiles);
      refreshFailure=undefined;
      assert.equal((await checkCliAuthorization({force:true})).state,'available');
      assert.equal((await cliStatus()).authorized,true);
      const backups=(await readdir(join(data,'cli-account'))).filter(name=>!oldFiles.has(name));
      assert.equal(backups.length,2);
      assert.ok(backups.some(name=>name.startsWith('.encryption_key.invalid-')));
      assert.ok(backups.some(name=>name.startsWith('credentials.enc.invalid-')));
      const keyBackup=backups.find(name=>name.startsWith('.encryption_key.invalid-'));
      const credentialBackup=backups.find(name=>name.startsWith('credentials.enc.invalid-'));
      assert.ok((await readFile(join(data,'cli-account',keyBackup))).equals(originalKey));
      assert.ok((await readFile(join(data,'cli-account',credentialBackup))).equals(originalCredentials));
    }
    const realRead=fileSystem.readFile;
    const protectedBytes=await readFile(account);
    const beforeDenied=refreshCalls;
    fileSystem.readFile=async (path,...args)=> {
      if(path===keyFile) throw Object.assign(new Error('fixture access denied'),{code:'EACCES'});
      return realRead(path,...args);
    };
    syncBuiltinESMExports();
    assert.equal((await checkCliAuthorization({force:true})).state,'check_failed');
    assert.equal(refreshCalls,beforeDenied);
    fileSystem.readFile=realRead;syncBuiltinESMExports();
    assert.ok((await readFile(account)).equals(protectedBytes));
    await writeFile(config,'{}');
    const last=calls;
    assert.equal((await checkCliAuthorization({force:true})).state,'unconfigured');
    assert.equal(calls,last);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home },
    encoding: 'utf8', timeout: 10_000, windowsHide: true,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
