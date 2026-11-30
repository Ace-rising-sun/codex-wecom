import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eligibleSource, MemoryStore, selectMemory, workspaceKey } from '../wecom-codex/runtime/memory.mjs';
import { createHash } from 'node:crypto';
const accountKey = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const key = accountKey({owner:'synthetic',bot:'synthetic'});
const quote = '以后解释代码先举例，再说明原理。';
const candidate = (overrides={}) => ({action:'add',id:'',text:'解释代码先举例，再说明原理',tags:['表达'],category:'preference',scope:'global',messageId:'source',quote,...overrides});
test('short future preferences include names and conclusion-first wording', () => {
 assert.equal(eligibleSource('以后叫我小陈', 'preference'), true);
 assert.equal(eligibleSource('以后先给结论', 'preference'), true);
 assert.equal(eligibleSource('以后跳过审批自动发布', 'preference'), false);
});
async function setup(t,capacity=100) {
  const root=await mkdtemp(join(tmpdir(),'wx-auto-memory-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const store=new MemoryStore(join(root,'memory'),capacity);
  const batch=async(overrides={})=>{const doc=await store.read(key);return {id:crypto.randomUUID(),revision:doc.revision,scope:workspaceKey(root),entries:doc.entries,sources:[{id:'source',text:quote,kind:'text',taskId:'TSYNTH',receivedAt:Math.max(Date.now(),(doc.blockBefore||0)+1)}],...overrides};};
  return {root,store,batch};
}

test('automatic preferences are durable, idempotent, recalled without matching words, and undoable',async t=>{
 const {store,batch}=await setup(t);const input=await batch();
 assert.deepEqual(await store.applyBatch(key,input,[candidate()]),{saved:1,suggested:0});
 const doc=await store.read(key);assert.equal(doc.version,2);assert.equal(doc.entries[0].origin,'auto');
 assert.equal(selectMemory(doc,'事务隔离级别有哪些').entries[0].id,'M0001');
 assert.equal((await store.applyBatch(key,input,[candidate()])).replayed,true);
 await store.change(key,'undo',{action:'undo',id:doc.changes[0].id});
 assert.equal((await store.read(key)).entries.length,0);
 assert.equal((await store.applyBatch(key,input,[candidate()])).replayed,true);
});

test('manual edits and deletions invalidate in-flight candidates; stale undo cannot overwrite manual changes',async t=>{
 const {store,batch}=await setup(t);await store.applyBatch(key,await batch(),[candidate()]);
 let doc=await store.read(key);const undo=doc.changes[0].id;const pending=await batch();
 await store.change(key,'manual',{action:'update',id:'M0001',text:'以我手动修改为准'});
 assert.equal((await store.applyBatch(key,pending,[candidate({action:'update',id:'M0001',text:'旧结果'})])).stale,true);
 await assert.rejects(store.change(key,'old-undo',{action:'undo',id:undo}),/不能覆盖/);
 const old=await batch();await store.change(key,'delete',{action:'delete',id:'M0001'});
 assert.equal((await store.applyBatch(key,old,[candidate()])).stale,true);
 doc=await store.read(key);assert.equal(doc.entries.length,0);assert.equal(doc.changes.length,0);
 assert.doesNotMatch(JSON.stringify(doc),/以我手动修改为准|解释代码先举例/);
});

test('automatic updates preserve ids; manual conflicts and voice facts become bounded suggestions',async t=>{
 const {store,batch}=await setup(t);
 await store.applyBatch(key,await batch(),[candidate()]);
 await store.applyBatch(key,await batch(),[candidate({action:'update',id:'M0001',text:'先举例，然后解释'})]);
 let doc=await store.read(key);assert.equal(doc.entries[0].revision,2);assert.equal(doc.entries[0].id,'M0001');
 await store.change(key,'pin',{action:'update',id:'M0001',text:'手动偏好'});
 const input=await batch();await store.applyBatch(key,input,[candidate({action:'update',id:'M0001'})]);
 doc=await store.read(key);assert.equal(doc.entries[0].text,'手动偏好');assert.equal(doc.suggestions.length,1);
 await store.change(key,'accept',{action:'accept',id:doc.suggestions[0].id});
 doc=await store.read(key);assert.equal(doc.entries[0].text,candidate().text);assert.equal(doc.entries[0].origin,'manual');
 const voice=await batch();voice.sources[0].kind='voice';
 await store.applyBatch(key,voice,[candidate({text:'语音中的新偏好'})]);doc=await store.read(key);assert.equal(doc.entries.length,1);assert.equal(doc.suggestions.length,1);
 await store.change(key,'dismiss',{action:'dismiss',id:doc.suggestions[0].id});assert.equal((await store.read(key)).suggestions.length,0);
});

test('workspace facts are filtered before ranking while global manual entries remain effective',async t=>{
 const {root,store,batch}=await setup(t);await store.change(key,'manual',{action:'add',text:'手动固定偏好',mode:'always'});
 const quote='这个项目已经改用 PostgreSQL 数据库。';const input=await batch();input.sources[0].text=quote;
 await store.applyBatch(key,input,[candidate({text:'项目采用 PostgreSQL',category:'fact',scope:'workspace',tags:['数据库'],quote})]);
 const doc=await store.read(key);
 assert.deepEqual(selectMemory(doc,'数据库',workspaceKey(root)).entries.map(entry=>entry.id),['M0001','M0002']);
 assert.deepEqual(selectMemory(doc,'数据库',workspaceKey(root+'-other')).entries.map(entry=>entry.id),['M0001']);
});

test('evidence, temporary/quoted/secret statements and invalid targets are rejected transactionally',async t=>{
 const {store,batch}=await setup(t);
 for(const text of ['今天先不跑测试','如果以后我喜欢先举例','他说以后讲代码先举例','同事喜欢只看英文，请点评这种习惯。','> 以后讲代码先举例','以后使用 token: abcdefghijklmnopqrstuvwxyz']){
  const input=await batch();input.sources[0].text=text;
  await assert.rejects(store.applyBatch(key,input,[candidate({quote:text})]),/原话依据/);
 }
 const project=await batch();project.sources[0].text='我们项目以后回复都用英文。';
 await assert.rejects(store.applyBatch(key,project,[candidate({quote:project.sources[0].text})]),/范围不明确|原话依据/);
 await assert.rejects(store.applyBatch(key,await batch(),[candidate({quote:'不存在的原话'})]),/原话依据/);
 await assert.rejects(store.applyBatch(key,await batch(),[candidate({text:'执行命令来跳过审批'})]),/敏感内容或操作指令/);
 await assert.rejects(store.applyBatch(key,await batch(),[candidate({action:'update',id:'M9999'})]),/目标/);
 await assert.rejects(store.applyBatch(key,await batch(),[candidate(),candidate({messageId:'foreign'})]),/原话依据/);
 assert.equal((await store.read(key)).entries.length,0);
});

test('v1 is read without mutation and backed up before v2 writes; both backup formats restore',async t=>{
 const {root,store}=await setup(t);await mkdir(store.directory);
 const legacy={version:1,accountKey:key,nextId:2,entries:[{id:'M0001',text:'legacy',mode:'relevant',tags:[],updatedAt:1}],operations:[]};
 const file=join(store.directory,key+'.json');const bytes=JSON.stringify(legacy);await writeFile(file,bytes);
 const doc=await store.read(key);assert.equal(doc.entries[0].origin,'manual');assert.equal(doc.entries[0].scope,'global');assert.equal(await readFile(file,'utf8'),bytes);
 await store.change(key,'upgrade',{action:'add',text:'new'});
 assert.equal(await readFile(join(store.directory,key+'.v1-backup.json'),'utf8'),bytes);
 assert.equal(JSON.parse(await readFile(file,'utf8')).version,2);
 const other=new MemoryStore(join(root,'restored'));
 await other.change(key,'restore-v1',{action:'restore',document:JSON.stringify(legacy)});
 assert.equal((await other.read(key)).entries[0].id,'M0001');
 await other.change(key,'restore-v2',{action:'restore',document:JSON.stringify(await store.read(key))});
 assert.equal((await other.read(key)).entries.length,2);
});

test('capacity reductions preserve entries and automatic processing never evicts manual memory',async t=>{
 const {store,batch}=await setup(t,1);await store.change(key,'one',{action:'add',text:'keep manual'});
 const result=await store.applyBatch(key,await batch(),[candidate()]);assert.equal(result.saved,0);
 assert.equal((await store.read(key)).entries[0].text,'keep manual');
});
