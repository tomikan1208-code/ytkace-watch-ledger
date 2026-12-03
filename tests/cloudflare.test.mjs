import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from '../cloudflare/worker.mjs';

function setUp() {
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../cloudflare/migrations/0001_sessions.sql',import.meta.url),'utf8'));
  let error;
  const env={LEDGER_USER:'owner',LEDGER_PASSWORD:'p'.repeat(40),LEDGER_TOKEN:'t'.repeat(40),DB:{
    prepare(q){return {bind(...a){return {
      async first(){if(error)throw Error(error);return sql.prepare(q).get(...a)??null;},
      async all(){if(error)throw Error(error);return {results:sql.prepare(q).all(...a)};}
    };}};}
  }};
  async function fetch(path,role='viewer',d) {
    const headers={};
    if(role==='viewer') headers.Authorization='Basic '+btoa('owner:'+env.LEDGER_PASSWORD);
    if(role==='device') headers.Authorization='Bearer '+env.LEDGER_TOKEN;
    if(d!==undefined) headers['Content-Type']='application/json';
    return worker.fetch(new Request('https://example.test'+path,{headers,method:d===undefined?'GET':'POST',
      body:d===undefined?undefined:typeof d==="string"?d:JSON.stringify(d)}),env);
  }
  return {fetch,fail(x){error=x;},close(){sql.close();}};
}
const make=()=>({id:crypto.randomUUID(),video:'aaaaaaaaaaa',started:1796230800000,revision:1,
 events:[['open',0,0,0,0],['watch',0,10000,2000,5000],['seek',10000,6000,0,0],['end',6000,6000,0,0]]});
const write='/api/v1/session',backup='/api/v1/backup';

test('separate read and write secrets; no anonymous read', async t=>{
  const c=setUp();t.after(c.close);
  assert.equal((await c.fetch(backup,'none')).status,401);
  assert.equal((await c.fetch(backup,'device')).status,401);
  assert.equal((await c.fetch(write,'viewer',make())).status,401);
  assert.equal((await c.fetch(write,'device',make())).status,204);
});
test('retry and stale updates do not duplicate; backup cursor handles same timestamp',async t=>{
  const c=setUp();t.after(c.close);
  const d=make(),newer={...d,revision:2},other=make();
  for(const x of [d,newer,d,other]) assert.equal((await c.fetch(write,'device',x)).status,204);
  assert.equal((await c.fetch(write,'device',{...d,video:'bbbbbbbbbbb'})).status,409);
  const p=await (await c.fetch(backup+'?limit=1')).json();
  const q=await (await c.fetch(backup+'?limit=1&'+new URLSearchParams(p.next))).json();
  assert.deepEqual([...p.sessions,...q.sessions].sort((a,b)=>a.id.localeCompare(b.id)),[newer,other].sort((a,b)=>a.id.localeCompare(b.id)));
  assert.equal(q.next,null);
});
test('full, daily limit, transient failure have distinct retry responses',async t=>{
  const c=setUp();t.after(c.close);
  for(const [e,status,code] of [['D1_ERROR: database or disk is full: SQLITE_FULL',507,'storage_full'],
    ["Your account has exceeded D1's free tier daily row write limit.",429,'daily_limit'],
    ['unknown error',503,'storage_unavailable']]) {
    c.fail(e);
    const r=await c.fetch(write,'device',make());assert.equal(r.status,status);assert.equal((await r.json()).code,code);
  }
});
test('invalid session and oversized body rejected',async t=>{
  const c=setUp();t.after(c.close);
  assert.equal((await c.fetch(write,'device',{...make(),video:'bad'})).status,400);
  assert.equal((await c.fetch(write,'device','x'.repeat(128001))).status,413);
});

test('replica metadata is authenticated and missing, stale, or failed replica fails closed',async t=>{
  const c=setUp();t.after(c.close);
  const d=make();
  const check=(r,role='device')=>c.fetch('/api/v1/replica?id='+d.id+'&revision='+r,role);
  assert.equal((await check(1,'none')).status,401);
  assert.equal((await check(1)).status,404);
  assert.equal((await c.fetch(write,'device',{...d,revision:2})).status,204);
  const verified=await check(2);
  assert.equal(verified.status,204);
  assert.equal(verified.headers.get("X-WatchLedger-Replica"),"verified");
  assert.match(verified.headers.get("Cache-Control"),/no-store/);
  assert.equal((await check(3)).headers.get("X-WatchLedger-Replica"),null);
  assert.equal((await check(3)).status,404);
  c.fail('D1 storage unavailable');
  assert.equal((await check(2)).status,503);
});
