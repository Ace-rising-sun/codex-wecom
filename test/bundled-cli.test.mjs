import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('bundled CLI works with an isolated account and provides all business skills', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wecom cli-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }));
  const parent = process.platform === 'win32' ? home : join(home, 'Library', 'Application Support');
  const target = join(parent, 'WeCom Codex', 'package');
  const platform = `cli-${process.platform}-${process.arch}`;
  const require = createRequire(new URL('../wecom-codex/package.json', import.meta.url));
  const native = dirname(require.resolve(`@wecom/${platform}/package.json`));
  await mkdir(join(target, 'node_modules', '@wecom'), { recursive: true });
  await cp(native, join(target, 'node_modules', '@wecom', platform), { recursive: true });
  await cp(new URL('../wecom-codex/node_modules/@wecom/cli/', import.meta.url),
    join(target, 'node_modules', '@wecom', 'cli'), { recursive: true });
  await writeFile(join(target, 'package.json'), '{}');
  const cli = new URL('../wecom-codex/runtime/cli.mjs', import.meta.url).href;
  const program = `
    import assert from 'node:assert/strict';
    import { execFileSync } from 'node:child_process';
    import { businessContext, checkCliAuthorization, cliEnvironment, cliExecutable, cliStatus } from ${JSON.stringify(cli)};
    const { ensureOfficeAuthorization, officeEnvironment } = await import(new URL('cli-auth.mjs', ${JSON.stringify(cli)}));
    const {writeFile} = await import('node:fs/promises');
    const {join} = await import('node:path');
    assert.match(execFileSync(cliExecutable(), ['--version'], {encoding:'utf8'}), /wecom-cli 1\\.3\\.4/);
    const status = await cliStatus();
    assert.equal(status.installed, true);
    assert.equal(status.authorized, false);
    assert.equal(status.renewing, false);
    assert.equal((await checkCliAuthorization({force:true})).state, 'unconfigured');
    const data = process.platform === 'win32' ? process.env.LOCALAPPDATA : join(process.env.HOME,'Library','Application Support');
    await writeFile(join(data,'WeCom Codex','config.json'), JSON.stringify({botId:'fixture-robot', secret:'fixture-secret'}));
    globalThis.fetch = async () => ({ok:true,json:async()=>({errcode:0,token:'fixture-only-token'})});
    assert.equal((await ensureOfficeAuthorization()).state,'ready');
    assert.equal(execFileSync(cliExecutable(),['auth','show','--status'],{
      env:officeEnvironment(process.env),encoding:'utf8',
    }).trim(),'authorized');
    const env = cliEnvironment({PATH:'fixture'});
    assert.equal(env.PATH.endsWith('fixture'), true);
    assert.equal(env.PATH.includes('@wecom'), true);
    const context = await businessContext();
    assert.equal((context.match(/SKILL\\.md —/g) ?? []).length, 15);
    assert.ok(context.includes('wecomcli-todo'));
    assert.ok(context.includes('wecomcli-pptx'));
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
    encoding: 'utf8', timeout: 20_000, windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home,
      WECOM_CLI_CONFIG_DIR: join(home, 'cli-account'), WECOM_CLI_ACCESS_TOKEN: '' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const direct = spawnSync(process.execPath, [fileURLToPath(cli), '--version'], {
    encoding: 'utf8', timeout: 5_000, windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, LOCALAPPDATA: home },
  });
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stdout, /wecom-cli 1\.3\.4/);
});
