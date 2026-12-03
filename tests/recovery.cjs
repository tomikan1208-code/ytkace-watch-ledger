// Local only. Exercises Worker/D1, actual HTTP interruption, PC backup/verify/restore, and optional Chromium.
const assert=require("node:assert/strict");
const {createRequire}=require("node:module");
const {execFile}=require("node:child_process");
const {createServer}=require("node:http");
const {once}=require("node:events");
const {tmpdir}=require("node:os");
const {join,resolve}=require("node:path");
const {mkdtemp,readFile,rm}=require("node:fs/promises");
const {promisify}=require("node:util");
const {randomUUID}=require("node:crypto");
const exec=promisify(execFile);
const deps=process.env.MINIFLARE_ROOT;
const req=deps?createRequire(resolve(deps,"package.json")):require;
const {Miniflare}=req("miniflare");
const root=resolve(__dirname,".."), fixtures=join(root,"cloudflare");
const password="p".repeat(40),token="t".repeat(40);
const write={Authorization:"Bearer "+token,"Content-Type":"application/json"};

async function makeWorker() {
    const mf=new Miniflare({modules:true,scriptPath:join(fixtures,"worker.mjs"),compatibilityDate:"2026-07-30",
        d1Databases:["DB"],bindings:{LEDGER_USER:"owner",LEDGER_PASSWORD:password,LEDGER_TOKEN:token}});
    const sql=(await readFile(join(fixtures,"migrations","0001_sessions.sql"),"utf8")).split(";").map(s=>s.trim()).filter(Boolean);
    const db=await mf.getD1Database("DB");
    await db.batch(sql.map(s=>db.prepare(s)));
    return mf;
}
async function bridge(mf) {
    let breakPage=false, dropAfterPost=false;
    const s=createServer(async (incoming,outgoing)=>{
        try {
            const {method,url}=incoming, chunks=[];
            for await (const chunk of incoming) chunks.push(chunk);
            const headers=new Headers();
            for (const [key,value] of Object.entries(incoming.headers))
                if (value && typeof value==="string") headers.set(key,value);
            if (breakPage && url.startsWith("/api/v1/backup") && !url.includes("after=0&")) {
                incoming.socket.destroy(); return;
            }
            const res=await mf.dispatchFetch("https://synthetic.test"+url,{method,headers,body:chunks.length?Buffer.concat(chunks):undefined});
            if (dropAfterPost && method==="POST") {
                assert.equal(res.status,204);dropAfterPost=false;incoming.socket.destroy();return;
            }
            outgoing.writeHead(res.status,Object.fromEntries(res.headers.entries()));
            outgoing.end(Buffer.from(await res.arrayBuffer()));
        } catch(error) { outgoing.destroy(error); }
    });
    s.listen(0,"127.0.0.1");await once(s,"listening");
    return {base:"http://127.0.0.1:"+s.address().port,
        breakPage(v){breakPage=v;}, dropAfterPost(){dropAfterPost=true;},
        async close(){s.closeAllConnections?.();await new Promise(r=>s.close(r));}};
}
const pc=async (action,base,file)=>JSON.parse((await exec("python3",["-c",`
import json,sys
from cloudflare import backup
action,base,path,password,token=sys.argv[1:]
password=bytes.fromhex(password).decode()
token=bytes.fromhex(token).decode()
args=(base,path,"owner",password) if action=="pull" else (base,path,token)
print(json.dumps(getattr(backup,action)(*args)))`,action,base,file,Buffer.from(password).toString("hex"),
    Buffer.from(token).toString("hex")],{cwd:root})).stdout);
async function browserCheck(base) {
    if (!process.env.CHROMIUM_PATH) return;
    const {chromium}=req("playwright-core");
    const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH,headless:true});
    try {
        const page=await browser.newPage({viewport:{width:390,height:844},httpCredentials:{username:"owner",password,origin:base}});
        const thumbnailRequests=[];
        await page.route(url=>url.origin===base && url.pathname==="/api/v1/thumbnail",async route=>{
            thumbnailRequests.push(route.request());
            await route.fulfill({status:200,contentType:"image/gif",
                body:Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=","base64")});
        });
        const result=await page.goto(base+"/?range=all");
        assert.equal(result.status(),200);
        assert.equal(await page.getByRole("heading",{name:"視聴ログの統計"}).count(),1);
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);
        await page.getByRole("link",{name:"aaaaaaaaaaa",exact:true}).first().click();
        assert.equal(await page.getByRole("heading",{name:"視聴セッション（日本時間）"}).count(),1);
        assert.equal(await page.getByText("5秒 → 10秒",{exact:true}).count(),1);
        await page.getByLabel("集計期間").selectOption("90");
        await page.getByRole("button",{name:"表示",exact:true}).click();
        assert.match(page.url(),/range=90/);
        assert.equal(await page.getByRole("heading",{name:/aaaaaaaaaaa/}).count(),1);
        assert.equal(thumbnailRequests.length,0);
        const detail=await page.goto(base+"/?range=all&video=bbbbbbbbbbb");
        assert.equal(detail.status(),200);
        assert.equal(await page.getByRole("heading",{name:'日本語 / "<動画>" 😀',exact:true}).count(),1);
        assert.equal(await page.getByText(/実験チャンネル/).count(),1);
        assert.equal(thumbnailRequests.length,0);
        await page.getByRole("button",{name:"YouTubeのサムネイルを表示",exact:true}).click();
        const image=page.getByRole("img",{name:"YouTubeサムネイル"});
        await image.waitFor();
        await page.waitForFunction(()=>document.querySelector('img[alt="YouTubeサムネイル"]')?.complete);
        assert.equal(thumbnailRequests.length,1);
        const [request]=thumbnailRequests;
        assert.equal(request.url(),base+"/api/v1/thumbnail?video=bbbbbbbbbbb");
        assert.equal(request.headers().referer,undefined);
        console.log("390px Chromium: detail, period controls, escaped metadata and opted-in thumbnail passed");
    } finally {await browser.close();}
}
(async()=>{
    const tmp=await mkdtemp(join(tmpdir(),"ledger-recovery-"));
    let one,two,source,target;
    try {
        one=await makeWorker();two=await makeWorker();
        source=await bridge(one);target=await bridge(two);
        const backup=join(tmp,"backup.json");
        const now=Date.now()-3600_000;
        const a={id:randomUUID(),video:"aaaaaaaaaaa",started:now,revision:1,events:[
            ["open",0,0,0,0],["watch",0,10000,2000,5000],["seek",10000,5000,0,0],["watch",5000,10000,1000,5000]]};
        const send=(s)=>fetch(source.base+"/api/v1/session",{method:"POST",headers:write,body:JSON.stringify(s)});
        source.dropAfterPost();
        await assert.rejects(send(a));
        assert.equal((await send(a)).status,204);
        assert.equal(await pc("pull",source.base,backup),1);
        const previous=await readFile(backup);
        for(let i=1;i<=51;++i){
            const d={...a,id:randomUUID(),video:"bbbbbbbbbbb",started:now+i*60_000,events:[["open",0,0,0,0]]};
            if(i===51){ d.title='日本語 / "<動画>" 😀'; d.channel="実験チャンネル"; }
            assert.equal((await send(d)).status,204);
        }
        source.breakPage(true);
        await assert.rejects(pc("pull",source.base,backup));
        assert.deepEqual(await readFile(backup),previous);
        source.breakPage(false);
        assert.equal(await pc("pull",source.base,backup),52);
        assert.deepEqual(await pc("verify",target.base,backup),[0,52]);
        assert.equal(await pc("restore",target.base,backup),52);
        assert.equal(await pc("restore",target.base,backup),52);
        assert.deepEqual(await pc("verify",target.base,backup),[52,0]);
        const targetFile=join(tmp,"restored.json");
        assert.equal(await pc("pull",target.base,targetFile),52);
        assert.deepEqual(JSON.parse(await readFile(targetFile)).sessions,JSON.parse(await readFile(backup)).sessions);
        const stored=JSON.parse(await readFile(targetFile)).sessions;
        assert.equal(stored.find(s=>s.title)?.title,'日本語 / "<動画>" 😀');
        assert.equal(stored.find(s=>s.title)?.channel,"実験チャンネル");
        assert.equal(stored.find(s=>s.video==="aaaaaaaaaaa")?.title,undefined);
        await browserCheck(source.base);
        console.log("Lost 204 + retry, interrupted paginated PC backup, restore twice and 52 exact replicas passed");
    } finally {
        await source?.close();await target?.close();await one?.dispose();await two?.dispose();
        await rm(tmp,{recursive:true,force:true});
    }
})().catch(error=>{console.error(error);process.exitCode=1;});
