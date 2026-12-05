import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import replica from "./replica_helpers.cjs";
import worker, {valid} from '../cloudflare/worker.mjs';

function setUp() {
  const sql=new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../cloudflare/migrations/0001_sessions.sql',import.meta.url),'utf8'));
  let error;
  const env={LEDGER_USER:'owner',LEDGER_D1_LIMIT_BYTES:"500000000",LEDGER_PASSWORD:'p'.repeat(40),LEDGER_TOKEN:'t'.repeat(40),DB:{
    prepare(q){return {bind(...a){return {
      async first(){if(error)throw Error(error);return sql.prepare(q).get(...a)??null;},
      async all(){if(error)throw Error(error);return {results:sql.prepare(q).all(...a),meta:{size_after:100_000}};}
    };}};}
  }};
  let viewCookie;
  const direct=(path,options={})=>worker.fetch(new Request('https://example.test'+path,options),env);
  const login=(overrides={},headers={})=>direct('/login',{method:'POST',headers:{Origin:'https://example.test','Content-Type':'application/x-www-form-urlencoded',...headers},body:new URLSearchParams({username:'owner',password:env.LEDGER_PASSWORD,...overrides})});
  async function fetch(path,role='viewer',d,extra) {
    const headers={...extra};
    if(role==='viewer') {
      if(path.startsWith('/api/v1/backup') || path==='/api/v1/session') headers.Authorization='Basic '+btoa('owner:'+env.LEDGER_PASSWORD);
      else headers.Cookie=viewCookie ||= (await login()).headers.get('Set-Cookie').split(';')[0];
    }
    if(role==='device') headers.Authorization='Bearer '+env.LEDGER_TOKEN;
    if(d!==undefined) headers['Content-Type']='application/json';
    return worker.fetch(new Request('https://example.test'+path,{headers,method:d===undefined?'GET':'POST',
      body:d===undefined?undefined:typeof d==="string"?d:JSON.stringify(d)}),env);
  }
  return {fetch,direct,login,rotatePassword(){env.LEDGER_PASSWORD='q'.repeat(40);},fail(x){error=x;},close(){sql.close();}};
}
const make=()=>({id:crypto.randomUUID(),video:'aaaaaaaaaaa',started:1796230800000,revision:1,
 events:[['open',0,0,0,0],['watch',0,10000,2000,5000],['seek',10000,6000,0,0],['end',6000,6000,0,0]]});
const write='/api/v1/session',backup='/api/v1/backup';

test('separate read and write secrets; no anonymous read', async t=>{
  const c=setUp();t.after(c.close);
  assert.equal((await c.fetch(backup,'none')).status,401);
  assert.equal((await c.fetch(backup,'device')).status,401);
  assert.equal((await c.fetch(write,'viewer',make())).status,401);
  const saved=await c.fetch(write,'device',make());
  assert.equal(saved.status,204);
  assert.equal(saved.headers.get('X-WatchLedger-D1-Used'),'100000');
  assert.equal(saved.headers.get('X-WatchLedger-D1-Limit'),'500000000');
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
  const path=(r)=>'/api/v1/replica?id='+d.id+'&revision='+r;
  const check=(r,override={})=>c.fetch(path(r),'device',undefined,replica.replicaHeaders({...d,revision:r,...override},'t'.repeat(40)));
  assert.equal((await c.fetch(path(1),'none')).status,401);
  assert.equal((await c.fetch(path(1),'device')).status,400);
  assert.equal((await check(1)).status,404);
  assert.equal((await c.fetch(write,'device',{...d,revision:2})).status,204);
  const verified=await check(2);
  assert.equal(verified.status,204);
  assert.equal(verified.headers.get("X-WatchLedger-Replica"),"verified");
  assert.match(verified.headers.get("Cache-Control"),/no-store/);
  assert.equal((await check(1)).status,204);
  assert.equal((await check(1,{video:'bbbbbbbbbbb'})).status,404);
  assert.equal((await check(2,{events:[['open',0,0,0,0]]})).status,404);
  assert.equal((await c.fetch(write,'device',{...d,revision:2,events:[['open',0,0,0,0]]})).status,409);
  assert.equal((await check(3)).headers.get("X-WatchLedger-Replica"),null);
  assert.equal((await check(3)).status,404);
  c.fail('D1 storage unavailable');
  assert.equal((await check(2)).status,503);
});

test('dashboard is private, serves video details, and rejects invalid filters', async t=>{
  const c=setUp();t.after(c.close);
  assert.equal((await c.fetch('/','none')).status,401);
  assert.equal((await c.fetch('/','device')).status,401);
  assert.equal((await c.fetch('/?video=bad')).status,400);
  assert.equal((await c.fetch('/?range=garbage')).status,400);
  const a=make(), b={...make(),started:a.started+60_000,video:'bbbbbbbbbbb'};
  const twice={...a,events:[['open',0,0,0,0],['watch',0,10000,2000,5000],['seek',10000,5000,0,0],['watch',5000,10000,1000,5000]]};
  for(const d of [twice,b]) assert.equal((await c.fetch(write,'device',d)).status,204);
  const overview=await c.fetch('/?range=all');
  assert.equal(overview.status,200);
  assert.match(overview.headers.get('content-type'),/^text\/html/);
  assert.match(overview.headers.get('cache-control'),/no-store/);
  assert.match(overview.headers.get('content-security-policy'),/frame-ancestors 'none'/);
  const html=await overview.text();
  assert.match(html,/次に見た動画（推定）/);
  assert.match(html,/100%（1\/1）/);
  assert.match(html,/15秒/);
  const detail=await (await c.fetch('/?range=all&video=aaaaaaaaaaa')).text();
  assert.match(detail,/繰り返し見た区間/);
  assert.match(detail,/0:05 → 0:10/);
  assert.match(detail,/10秒/);
  assert.doesNotMatch(detail,/bbbbbbbbbbb/);
});

test('Unicode metadata round trips and is part of the replica proof', async t=>{
  const c=setUp();t.after(c.close);
  const d={id:'00000000-0000-0000-0000-000000000001',video:'aaaaaaaaaaa',started:1796230800000,revision:4,
    events:[['open',0,0,0,0],['watch',0,10000,2000,5000],['end',10000,10000,0,0]],
    title:'日本語/abc "題名" 😀',channel:'テスト <ch> & 🧪'};
  const path='/api/v1/replica?id='+d.id+'&revision='+d.revision;
  assert.equal((await c.fetch(write,'device',d)).status,204);
  assert.equal((await c.fetch(write,'device',d)).status,204);
  assert.equal((await c.fetch(write,'device',{...d,channel:"Different"})).status,409);
  const headers=replica.replicaHeaders(d,'t'.repeat(40));
  assert.equal(headers['X-WatchLedger-Digest'],'db39afd6ac2f82074bdce7bb09a9c1fcb3f0ed6f48d585b09cd7d8e2169d5ea6');
  assert.equal((await c.fetch(path,'device',undefined,headers)).status,204);
  assert.equal((await c.fetch(path,'device',undefined,replica.replicaHeaders({...d,channel:"Different"},'t'.repeat(40)))).status,404);
  assert.deepEqual((await (await c.fetch(backup)).json()).sessions,[d]);
});

test('metadata only allows known bounded Unicode text fields', async t=>{
  const c=setUp();t.after(c.close);
  for(const value of [""," \ufeff　",null,true,17,["test"],"bad\nline","bad\u0085line","bad\ud800","😀".repeat(201)]) {
    for(const key of ["title","channel"]) {
      assert.equal((await c.fetch(write,'device',{...make(),[key]:value})).status,400);
    }
  }
  assert.equal((await c.fetch(write,'device',{...make(),title:"😀".repeat(200)})).status,204);
  assert.equal((await c.fetch(write,'device',{...make(),thumbnail:"https://bad.test/pixel"})).status,400);
  assert.equal((await c.fetch(write,'device',{...make(),"title,video":"test",video:undefined})).status,400);
});

test('dashboard uses newest known labels for each field, escapes HTML and handles missing metadata', async t=>{
  const c=setUp();t.after(c.close);
  const old=make(), newer={...make(),started:old.started+60_000,title:'Fresh <script>alert("x")</script>',channel:'Studio & "friends"'};
  const titleOnly={...make(),started:old.started+120_000,title:newer.title+"!"};
  const recentBlank={...make(),started:old.started+180_000};
  const unrelated={...make(),video:'bbbbbbbbbbb',started:old.started+240_000};
  for(const d of [old,newer,titleOnly,recentBlank,unrelated]) assert.equal((await c.fetch(write,'device',d)).status,204);
  const overview=await (await c.fetch('/?range=all')).text();
  const escaped='Fresh &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;!';
  assert.ok(overview.includes(escaped+'</span><small>Studio &amp; &quot;friends&quot;</small>'));
  assert.match(overview,/>bbbbbbbbbbb<\/a>/); // Legacy ID fallback, including transitions.
  assert.doesNotMatch(overview,/<script>|<img/);
  const detail=await (await c.fetch('/?range=all&video=aaaaaaaaaaa')).text();
  assert.ok(detail.includes(escaped+'</h1>'));
  assert.ok(detail.includes('Studio &amp; &quot;friends&quot; · 動画ID: aaaaaaaaaaa'));
});

test('thumbnail is opt-in, viewer-only, bounded and does not pass through client credentials', async t=>{
  const c=setUp();t.after(c.close);
  const d=make();
  assert.equal((await c.fetch(write,'device',d)).status,204);
  const page='/?range=all&video='+d.video;
  const image='/api/v1/thumbnail?video='+d.video;
  const jpeg=Uint8Array.from([255,216,255,1,255,217]);
  let upstream=()=>new Response(jpeg,{headers:{"Content-Type":"image/jpeg","Set-Cookie":"not-forwarded=1"}});
  const requests=[];
  t.mock.method(globalThis,'fetch',async (url, options)=>{
    requests.push({url,options});return upstream();
  });
  const initial=await c.fetch(page);
  assert.doesNotMatch(initial.headers.get('Content-Security-Policy'),/img-src/);
  const initialHtml=await initial.text();
  assert.match(initialHtml,/<button name="thumbnail" value="1">YouTubeのサムネイルを表示/);
  assert.doesNotMatch(initialHtml,/<img|i\.ytimg\.com|\/api\/v1\/thumbnail/);
  const lazy=await c.fetch('/?thumbnail=1');
  assert.equal(lazy.status,200);
  assert.match(lazy.headers.get('Content-Security-Policy'),/img-src 'self'/);
  assert.match(await lazy.text(),/loading="lazy"/);
  assert.equal((await c.fetch(page+'&thumbnail=other')).status,400);
  assert.equal((await c.fetch(image,'none')).status,401);
  assert.equal((await c.fetch(image,'device')).status,401);
  assert.equal((await c.fetch(image+'&video=bbbbbbbbbbb')).status,400);
  assert.equal((await c.fetch(image+'%0A')).status,400);
  assert.equal((await c.fetch('/api/v1/thumbnail?video=https%3A%2F%2Fother.test')).status,400);
  assert.equal((await c.fetch(image,'viewer',undefined,{'Sec-Fetch-Site':'cross-site'})).status,403);
  const preview=await c.fetch(page+'&thumbnail=1');
  assert.equal(preview.headers.get('Referrer-Policy'),'same-origin');
  assert.match(preview.headers.get('Content-Security-Policy'),/img-src 'self'/);
  const previewHtml=await preview.text();
  assert.ok(previewHtml.includes(`src="${image}"`));
  assert.match(previewHtml,/referrerpolicy="no-referrer"/);
  assert.doesNotMatch(previewHtml,/i\.ytimg\.com/);
  assert.equal(requests.length,0); // Opening pages is not itself an upstream fetch.
  const result=await c.fetch(image,'viewer',undefined,{
    'Sec-Fetch-Site':'same-origin',Referer:'https://example.test/private',Cookie:'private=1'});
  assert.equal(result.status,200);
  assert.equal(result.headers.get('Content-Type'),'image/jpeg');
  assert.equal(result.headers.get('Cache-Control'),'private, no-store');
  assert.equal(result.headers.get('Cross-Origin-Resource-Policy'),'same-origin');
  assert.equal(result.headers.get('Set-Cookie'),null);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()),jpeg);
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,'https://i.ytimg.com/vi/aaaaaaaaaaa/hqdefault.jpg');
  assert.deepEqual(requests[0].options.headers,{Accept:'image/jpeg'});
  assert.equal(requests[0].options.redirect,'manual');
  assert.equal(requests[0].options.cache,'no-store');
  assert.equal(requests[0].options.referrerPolicy,'no-referrer');
  assert.ok(requests[0].options.signal instanceof AbortSignal);
  for (const fake of [
    ()=>new Response('<script>bad</script>',{headers:{'Content-Type':'text/html'}}),
    ()=>new Response('<script>bad</script>',{headers:{'Content-Type':'image/jpeg'}}),
    ()=>new Response(jpeg,{headers:{'Content-Type':'image/jpeg','Content-Length':'1048577'}}),
    ()=>new Response(new Uint8Array(1048577),{headers:{'Content-Type':'image/jpeg'}}),
    ()=>new Response(null,{status:302,headers:{Location:'https://bad.test'}}),
    ()=>{throw new Error('upstream timeout');},
  ]) {
    upstream=fake;
    assert.equal((await c.fetch(image)).status,502);
  }
});


test('browser sign-in is opt-in, time-limited, private and separate from writer and backup credentials',async t=>{
  const c=setUp();t.after(c.close);
  const plain=await c.direct('/');
  assert.equal(plain.status,401);
  assert.equal(plain.headers.get('WWW-Authenticate'),null);
  assert.match(await plain.text(),/このブラウザを30日間覚える/);
  const bad=await c.login({password:'bad'});
  assert.equal(bad.status,401);
  assert.equal(bad.headers.get('Set-Cookie'),null);
  assert.equal((await c.login({}, {Origin:'https://other.test'})).status,403);
  const short=await c.login();
  assert.equal(short.status,303);
  assert.doesNotMatch(short.headers.get('Set-Cookie'),/Max-Age/);
  const long=await c.login({remember:'yes'});
  assert.equal(long.status,303);
  assert.equal(long.headers.get('Location'),'/');
  const full=long.headers.get('Set-Cookie');
  for(const piece of ['Path=/','Secure','HttpOnly','SameSite=Lax','Max-Age=2592000']) assert.ok(full.includes(piece));
  const Cookie=full.split(';')[0];
  assert.equal((await c.direct('/',{headers:{Cookie}})).status,200);
  const badCookie=Cookie.slice(0,-1)+(Cookie.endsWith('0')?'1':'0');
  assert.equal((await c.direct('/',{headers:{Cookie:badCookie}})).status,401);
  assert.equal((await c.direct('/',{headers:{Cookie:Cookie+'; '+Cookie}})).status,401);
  for(const path of [backup,write,'/api/v1/replica'])
    assert.equal((await c.direct(path,{headers:{Cookie}})).status,401);
  const logout=origin=>c.direct('/logout',{method:'POST',headers:{Cookie,Origin:origin}});
  assert.equal((await logout('https://other.test')).status,403);
  const cleared=await logout('https://example.test');
  assert.equal(cleared.status,303);
  assert.match(cleared.headers.get('Set-Cookie'),/^__Host-ledger_view=; Max-Age=0/);
  assert.equal((await c.direct('/')).status,401);
  const realNow=Date.now;
  try {
    Date.now=()=>realNow()+31*86400000;
    assert.equal((await c.direct('/',{headers:{Cookie}})).status,401);
  } finally {Date.now=realNow;}
  c.rotatePassword();
  assert.equal((await c.direct('/',{headers:{Cookie}})).status,401);
});

test('playback surface survives sync and backup without rewriting legacy records', async t => {
  const c=setUp();t.after(c.close);
  const legacy=make(), shorts={...make(),surface:'shorts'}, regular={...make(),surface:'regular'};
  for (const d of [legacy,shorts,regular]) assert.equal((await c.fetch(write,'device',d)).status,204);
  for (const bad of ['unknown','SHORTS',null,true,{}]) {
    assert.equal((await c.fetch(write,'device',{...make(),surface:bad})).status,400);
  }
  const data=await (await c.fetch(backup)).json();
  assert.deepEqual(new Map(data.sessions.map(d=>[d.id,d])),new Map([legacy,shorts,regular].map(d=>[d.id,d])));
  for (const [row,label] of [[shorts,'ショート画面'],[regular,'通常プレイヤー'],[legacy,'不明']]) {
    const html=await (await c.fetch('/?range=all&video=aaaaaaaaaaa&session='+row.id)).text();
    assert.ok(html.includes(' · '+label+'</span>'));
  }
});

test("timed pauses remain five-field events without accepting durations on seeks or other states",()=>{
 const d={id:"00000000-0000-0000-0000-000000000001",video:"aaaaaaaaaaa",started:1796230800000,revision:2,
  events:[["open",0,0,0,0],["pause",0,0,0,192340],["seek",0,1000,0,0],["end",1000,1000,0,0]]};
 assert.ok(valid(d));
 assert.ok(valid({...d,events:[d.events[0],["pause",0,0,0,0]]}));
 for(const malformed of [["pause",0,1,0,100],["pause",0,0,1000,100],["pause",0,0,0,86400001],
  ["seek",0,1,0,100],["play",0,0,0,100]]) assert.equal(valid({...d,events:[d.events[0],malformed]}),false);
});
