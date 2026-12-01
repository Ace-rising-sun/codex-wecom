import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const module = new URL('../install.mjs', import.meta.url).href;
const manager = new URL('../wecom-codex/runtime/manage.mjs', import.meta.url).href;

test('installation preflights unsent materials and restores the prior plugin on registration or backend failure', { timeout: 90_000 }, async t => {
  const home=await mkdtemp(join(tmpdir(),'wecom install recovery-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:4}));
  const parent=process.platform==='win32'?home:join(home,'Library','Application Support');
  const data=join(parent,'WeCom Codex');
  await mkdir(data,{recursive:true});
  const executable=join(home,process.platform==='win32'?'codex.exe':'codex');
  const program=`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import http from 'node:http';
    import {EventEmitter} from 'node:events';
    import {syncBuiltinESMExports} from 'node:module';
    import {writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    const executable=${JSON.stringify(executable)};
    writeFileSync(executable,'fixture');
    writeFileSync(join(${JSON.stringify(data)},'config.json'),JSON.stringify({botId:'fixture-robot',secret:'fixture-only-secret',controlKey:'a'.repeat(64)}));
    const old=join(${JSON.stringify(home)},'old-source');
    let registration={source:old,installed:true};
    let active=false,collectedMessages=0,failAdd=false,failMarketplace=false,failBackend=false,failStatus=false;
    const actions=[];
    childProcess.execFileSync=(file,args)=>{
      if(file==='/usr/bin/which')return executable;
      if(file===executable){
        if(args[0]==='login')return '';
        if(args[1]==='marketplace'){
          const action=args[2];
          if(action==='list')return JSON.stringify({marketplaces:registration.source?[{name:'wecom-local',marketplaceSource:{sourceType:'local',source:registration.source}}]:[]});
          actions.push('marketplace '+action);
          if(action==='remove'){registration.source=undefined;return '';}
          if(action==='add'){
            if(failMarketplace&&args[3]!==old){failMarketplace=false;throw Error('fixture marketplace failure');}
            registration.source=args[3];return '';
          }
        }
        if(args[1]==='list')return JSON.stringify({installed:registration.installed?[{pluginId:'wecom-codex@wecom-local',enabled:true}]:[]});
        if(args[1]==='add'){
          actions.push('plugin add');registration.installed=true;
          if(failAdd&&registration.source!==old){failAdd=false;throw Error('fixture add failure after registration');}
          return '';
        }
        if(args[1]==='remove'){actions.push('plugin remove');registration.installed=false;return '';}
        throw Error('Unexpected CLI command');
      }
      const action=args[1];actions.push('manager '+action);
      if(action==='update-bridge'&&failBackend)throw Error('fixture backend failed and rolled back');
      if(action==='status'&&failStatus)throw Error('fixture post-update status unavailable');
      if(action==='update-bridge'||action==='status')return '';
      throw Error('Unexpected manager command');
    };
    http.request=(_options,callback)=>{
      const req=new EventEmitter();req.setTimeout=()=>{};
      req.end=()=>queueMicrotask(()=>{
        const res=new EventEmitter();res.statusCode=200;res.setEncoding=()=>res;callback(res);
        res.emit('data',JSON.stringify({connected:true,paired:true,active,waiting:0,collectedMessages}));res.emit('end');
      });return req;
    };
    syncBuiltinESMExports();
    const {install,installPlugin}=await import(${JSON.stringify(module)});
    collectedMessages=1;await assert.rejects(install(),/analyze.*discard/);assert.deepEqual(actions,[]);
    collectedMessages=0;active=true;await assert.rejects(install(),/还有任务/);assert.deepEqual(actions,[]);active=false;
    failMarketplace=true;await assert.rejects(installPlugin(executable),/fixture marketplace/);
    assert.deepEqual(registration,{source:old,installed:true});
    failAdd=true;await assert.rejects(installPlugin(executable),/fixture add/);
    assert.deepEqual(registration,{source:old,installed:true});
    failBackend=true;await assert.rejects(install(),/fixture backend/);
    assert.deepEqual(registration,{source:old,installed:true});
    registration={source:old,installed:false};await assert.rejects(install(),/fixture backend/);
    assert.deepEqual(registration,{source:old,installed:false});
    registration={source:undefined,installed:false};await assert.rejects(install(),/fixture backend/);
    assert.deepEqual(registration,{source:undefined,installed:false});
    failBackend=false;await install();assert.notEqual(registration.source,old);assert.equal(registration.installed,true);
    registration={source:old,installed:true};failStatus=true;
    await assert.rejects(install(),/post-update status unavailable/);
    assert.notEqual(registration.source,old,'a completed backend update must keep its matching plugin');
    failStatus=false;
    collectedMessages=1;
    const afterInstall=actions.length;
    const errors=[];const originalError=console.error;console.error=message=>errors.push(message);
    process.argv[2]='update-bridge';
    await import(${JSON.stringify(manager)});
    assert.equal(process.exitCode,1);assert.match(errors.join(' '),/analyze.*discard/);
    assert.equal(actions.length,afterInstall,'backend preflight must not stop or alter the service');
    process.exitCode=0;console.error=originalError;
    console.log('install recovery verified');
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',program],{
    env:{...process.env,HOME:home,USERPROFILE:home,LOCALAPPDATA:home,PATH:home+(process.platform==='win32'?';':':')+process.env.PATH},
    encoding:'utf8',timeout:70000,windowsHide:true,
  });
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/recovery verified/);
});

test('a committed backend update keeps its new package when backup cleanup fails; startup failures still roll back', { timeout: 90_000 }, async t => {
  const home=await mkdtemp(join(tmpdir(),'wecom backend cleanup-'));
  t.after(()=>rm(home,{recursive:true,force:true,maxRetries:4}));
  const parent=process.platform==='win32'?home:join(home,'Library','Application Support');
  const data=join(parent,'WeCom Codex');
  await mkdir(data,{recursive:true});
  const program=`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import http from 'node:http';
    import fileSystem from 'node:fs/promises';
    import timers from 'node:timers/promises';
    import {EventEmitter} from 'node:events';
    import {syncBuiltinESMExports} from 'node:module';
    import {readFileSync} from 'node:fs';
    import {join,basename} from 'node:path';
    const data=${JSON.stringify(data)},runtime=join(data,'package');
    await fileSystem.writeFile(join(data,'config.json'),JSON.stringify({controlKey:'a'.repeat(64)}));
    const old={version:'fixture-old'};
    const reset=async()=>{
      await fileSystem.mkdir(runtime,{recursive:true});
      await fileSystem.writeFile(join(runtime,'package.json'),JSON.stringify(old));
    };
    await reset();
    const version=()=>JSON.parse(readFileSync(join(runtime,'package.json'),'utf8')).version;
    let loaded=true,cleanupBlocked=true,startupFails=false;
    const warnings=[];console.error=message=>warnings.push(String(message));
    const remove=fileSystem.rm;
    fileSystem.rm=async(path,options)=>{
      if(cleanupBlocked&&basename(path).startsWith('.previous-'))throw Object.assign(Error('fixture backup is in use'),{code:'EPERM'});
      return remove(path,options);
    };
    childProcess.execFileSync=(file,args)=>{
      if(args.includes('ci'))return '';
      let action;
      if(file==='/bin/launchctl')action=args[0];
      else {
        const script=Buffer.from(args.at(-1),'base64').toString('utf16le');
        action=script.includes('Get-ScheduledTask')?'state':script.includes('Stop-ScheduledTask')?'stop':script.includes('Start-ScheduledTask')?'start':undefined;
      }
      if(action==='print'){
        if(loaded)return '';
        throw Object.assign(Error('fixture service absent'),{stderr:'not loaded'});
      }
      if(action==='state')return loaded?'Running':'Ready';
      if(action==='stop'||action==='bootout'){loaded=false;return '';}
      if(action==='start'||action==='bootstrap'){loaded=true;return '';}
      throw Error('Unexpected process call');
    };
    timers.setTimeout=async()=>{};
    http.request=(_options,callback)=>{
      const req=new EventEmitter();req.setTimeout=()=>{};
      req.end=()=>queueMicrotask(()=>{
        if(!loaded){req.emit('error',Object.assign(Error('offline'),{code:'ECONNREFUSED'}));return;}
        const res=new EventEmitter();res.statusCode=200;res.setEncoding=()=>res;callback(res);
        res.emit('data',JSON.stringify({connected:!(startupFails&&version()!==old.version),paired:true,active:false,waiting:0,collectedMessages:0}));res.emit('end');
      });return req;
    };
    syncBuiltinESMExports();
    process.argv[2]='update-bridge';
    await import(${JSON.stringify(manager)}+'?cleanup');
    assert.equal(process.exitCode,undefined);
    assert.notEqual(version(),old.version);assert.equal(loaded,true);
    assert.ok(warnings.some(message=>message.includes('旧版本备份清理未完成')));
    const leftovers=(await fileSystem.readdir(data)).filter(name=>name.startsWith('.previous-'));
    assert.equal(leftovers.length,1);
    assert.equal(JSON.parse(await fileSystem.readFile(join(data,leftovers[0],'package.json'),'utf8')).version,old.version);
    cleanupBlocked=false;startupFails=true;warnings.length=0;
    await remove(runtime,{recursive:true,force:true});await reset();
    await import(${JSON.stringify(manager)}+'?startup');
    assert.equal(process.exitCode,1,'a failed replacement must still report failure');
    assert.equal(version(),old.version);assert.equal(loaded,true);
    assert.ok(warnings.some(message=>message.includes('未能恢复连接或配对状态')));
    assert.ok(!warnings.some(message=>message.includes('旧版本备份清理未完成')));
    process.exitCode=0;
    console.log('backend cleanup boundary verified');
  `;
  const result=spawnSync(process.execPath,['--input-type=module','-e',program],{
    env:{...process.env,HOME:home,USERPROFILE:home,LOCALAPPDATA:home},
    encoding:'utf8',timeout:70000,windowsHide:true,
  });
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);assert.match(result.stdout,/cleanup boundary verified/);
});
