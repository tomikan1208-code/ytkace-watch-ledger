const { createRequire }=require('node:module');
const { resolve }=require('node:path');
const assert=require('node:assert/strict');
const { readFileSync }=require('node:fs');
const { replicaHeaders }=require("./replica_helpers.cjs");
const { randomUUID }=require('node:crypto');

const source=process.env.MINIFLARE_ROOT;
const load=source ? createRequire(resolve(source,'package.json')) : require;
const { Miniflare }=load('miniflare');
const { MockAgent }=load('undici');
(async () => {
 const here=resolve(__dirname,'../cloudflare');
 const token='t'.repeat(40), password='p'.repeat(40);
 const fetchMock=new MockAgent();
 fetchMock.disableNetConnect();
 const mf=new Miniflare({modules:true,scriptPath:process.env.LEDGER_WORKER_BUNDLE || resolve(here,'worker.mjs'),
   compatibilityDate:'2026-07-30', d1Databases:['DB'],fetchMock,
   bindings:{LEDGER_USER:'owner',LEDGER_TOKEN:token,LEDGER_PASSWORD:password}});
 try {
  const db=await mf.getD1Database("DB");
  const ddl=readFileSync(resolve(here,'migrations/0001_sessions.sql'),'utf8');
  await db.batch(ddl.split(';').map(s=>s.trim()).filter(Boolean).map(s=>db.prepare(s)));
  const d={id:randomUUID(),video:"aaaaaaaaaaa",started:1796230800000,revision:1,title:"日本語/abc 😀",channel:"チャンネル",surface:"shorts",
    events:[["open",0,0,0,0],["watch",0,10000,2000,5000]]};
  const push=(data)=>mf.dispatchFetch('https://example.test/api/v1/session',{
    method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+token},body:JSON.stringify(data)});
  assert.equal((await push(d)).status,204);
  assert.equal((await push({...d,revision:2})).status,204);
  assert.equal((await push(d)).status,204);
  assert.equal((await push({...d,video:"bbbbbbbbbbb"})).status,409);
  const r=await mf.dispatchFetch('https://example.test/api/v1/backup',{
    headers:{Authorization:'Basic '+Buffer.from('owner:'+password).toString('base64')}});
  assert.equal(r.status,200);assert.deepEqual((await r.json()).sessions,[{...d,revision:2}]);
  const check=(rev,x=d)=>mf.dispatchFetch('https://example.test/api/v1/replica?id='+d.id+'&revision='+rev,
    {headers:replicaHeaders({...x,revision:rev},token)});
  const verified=await check(2);
  assert.equal(verified.status,204);
  assert.equal(verified.headers.get("X-WatchLedger-Replica"),"verified");
  assert.equal((await check(2,{...d,events:[["open",0,0,0,0]]})).status,404);
  assert.equal((await check(2,{...d,surface:"regular"})).status,404);
  assert.equal((await check(3)).status,404);
  const login=await mf.dispatchFetch('https://example.test/login',{
    method:'POST',redirect:'manual',headers:{Origin:'https://example.test','Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({username:'owner',password,remember:'yes'}).toString()});
  assert.equal(login.status,303);
  const Cookie=login.headers.get('Set-Cookie').split(';')[0];
  const ui=await mf.dispatchFetch('https://example.test/?range=all&video='+d.video,{
    headers:{Cookie}});
  assert.equal(ui.status,200); const html=await ui.text();
  assert.match(html,/視聴した回/); assert.match(html,/ショート画面/); assert.match(html,/日本語\/abc 😀/); assert.doesNotMatch(html,/<img /);
  const individual=await mf.dispatchFetch('https://example.test/?range=all&video='+d.video+'&session='+d.id,{headers:{Cookie}});
  assert.equal(individual.status,200); assert.match(await individual.text(),/この回の実再生 5秒/);
  const bytes=Buffer.from([255,216,255,1,255,217]);
  fetchMock.get('https://i.ytimg.com').intercept({method:'GET',path:'/vi/'+d.video+'/hqdefault.jpg',
      headers:{Accept:'image/jpeg'},})
    .reply(200,bytes,{headers:{'Content-Type':'image/jpeg'}});
  const thumb=await mf.dispatchFetch('https://example.test/api/v1/thumbnail?video='+d.video,{
    headers:{Cookie}});
  assert.equal(thumb.status,200);
  assert.deepEqual(Buffer.from(await thumb.arrayBuffer()),bytes);
  const next={...d,id:randomUUID(),started:d.started+20000};
  assert.equal((await push(next)).status,204);
  const joined=()=>mf.dispatchFetch('https://example.test/?range=all&video='+d.video+'&session='+d.id+'&join=1',{headers:{Cookie}});
  assert.match(await (await joined()).text(),/2件の近い記録/);
  assert.equal((await push({...next,id:randomUUID(),started:d.started+10000,video:"bbbbbbbbbbb"})).status,204);
  assert.match(await (await joined()).text(),/つなげられる近い記録はありません/);
  fetchMock.assertNoPendingInterceptors();
  console.log('Cloudflare local Worker, D1, replica, dashboard and thumbnail proxy passed');
 } finally { await mf.dispose(); await fetchMock.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
