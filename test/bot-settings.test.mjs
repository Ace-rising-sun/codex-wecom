import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const module = new URL('../wecom-codex/runtime/bot-settings.mjs', import.meta.url).href;

test('failed bot changes restore configuration and chat state before restarting the old bot', async t => {
  const home = await mkdtemp(join(tmpdir(), 'wecom bot recovery-'));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 4 }));
  const parent = process.platform === 'win32' ? home : join(home, 'Library', 'Application Support');
  const data = join(parent, 'WeCom Codex');
  await mkdir(data, { recursive: true });
  const program = `
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import http from 'node:http';
    import timers from 'node:timers/promises';
    import {EventEmitter} from 'node:events';
    import {syncBuiltinESMExports} from 'node:module';
    import {readFileSync,writeFileSync,existsSync,rmSync} from 'node:fs';
    import {join} from 'node:path';
    const data=${JSON.stringify(data)};
    const config=join(data,'config.json'), state=join(data,'state.json');
    const original={botId:'old-robot',secret:'fixture-secret',workspace:${JSON.stringify(home)},controlKey:'a'.repeat(64)};
    const history={botId:'old-robot',owner:'paired',thread:'old-thread',groups:[{chatId:'fixture-group',thread:'group-thread'}]};
    writeFileSync(config,JSON.stringify(original));writeFileSync(state,JSON.stringify(history));
    let running=true,collectedMessages=0,active=false,controlError;
    const actions=[];
    const read=path=>JSON.parse(readFileSync(path,'utf8'));
    childProcess.execFileSync=(_file,args)=>{
      const action=args[1]; actions.push(action);
      if(action==='stop'){running=false;return '';}
      if(action==='start'){
        running=true;
        const current=read(config);
        if(current.botId==='old-robot') assert.deepEqual(read(state),history,'restore state before restarting old bot');
        else writeFileSync(state,JSON.stringify({botId:current.botId,groups:[],seen:[]}));
        return '';
      }
      throw Error('Unexpected manager action');
    };
    childProcess.spawn=()=>{
      const child=new EventEmitter(); child.stdin=new EventEmitter();
      child.stdin.end=input=>{
        const next=JSON.parse(input);writeFileSync(config,JSON.stringify(next));
        writeFileSync(state,JSON.stringify({botId:next.botId,groups:[],seen:[]}));running=true;
        queueMicrotask(()=>child.emit('exit',0));
      };
      return child;
    };
    timers.setTimeout=async()=>{};
    http.request=(options,callback)=>{
      const req=new EventEmitter();req.setTimeout=()=>{};
      req.end=()=>queueMicrotask(()=>{
        if(controlError){req.emit('error',Object.assign(Error('fixture control failure'),{code:controlError}));return;}
        if(!running){req.emit('error',Object.assign(Error('offline'),{code:'ECONNREFUSED'}));return;}
        const response=new EventEmitter();response.statusCode=200;response.setEncoding=()=>response;
        callback(response);
        const current=read(config);
        response.emit('data',JSON.stringify({connected:current.botId==='old-robot',paired:current.botId==='old-robot',active,waiting:0,collectedMessages}));
        response.emit('end');
      });
      return req;
    };
    syncBuiltinESMExports();
    const {configureBot}=await import(${JSON.stringify(module)});
    const next={botId:'new-robot',secret:'fixture-new-secret',workspace:${JSON.stringify(home)}};
    controlError='EACCES';
    await assert.rejects(configureBot(next),{code:'EACCES'});assert.deepEqual(actions,[]);
    controlError=undefined;
    collectedMessages=1;
    await assert.rejects(configureBot(next),/analyze.*discard/);
    assert.deepEqual(actions,[]);assert.deepEqual(read(config),original);assert.deepEqual(read(state),history);
    collectedMessages=0;active=true;
    await assert.rejects(configureBot(next),/还有任务/);assert.deepEqual(actions,[]);
    active=false;
    await assert.rejects(configureBot(next),/已恢复旧配置/);
    assert.deepEqual(read(config),original);assert.deepEqual(read(state),history);assert.equal(running,true);
    assert.deepEqual(actions,['stop','start','stop','start']);
    running=false;rmSync(config);actions.length=0;
    await assert.rejects(configureBot(next),/未能在规定时间内完成认证/);
    assert.equal(existsSync(config),false);assert.deepEqual(read(state),history);assert.equal(running,false);
    console.log('bot recovery verified');
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',program],{
    env:{...process.env,HOME:home,USERPROFILE:home,LOCALAPPDATA:home},encoding:'utf8',timeout:10000,windowsHide:true,
  });
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/recovery verified/);
});
