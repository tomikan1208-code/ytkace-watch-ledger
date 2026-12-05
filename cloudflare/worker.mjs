import {dashboardOptions, pageHeaders, readForDashboard, renderDashboard, thumbnailPageHeaders} from "./dashboard.mjs";
const short = /^[A-Za-z0-9_-]{11}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const secret = /^[A-Za-z0-9_-]{32,128}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const sessionFields = ["events","id","revision","started","video"];
const canonicalFields = ["channel","events","id","revision","started","surface","title","video"];
const metadataValid = (s) => typeof s === "string" && s.length <= 400 && s.trim() !== "" &&
  !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(s) && [...s].length <= 200;
const states = new Set(["open", "play", "pause", "unknown", "waiting", "end"]);
const enc = new TextEncoder();
const int = (x, min, max) => Number.isSafeInteger(x) && x >= min && x <= max;
const cleanTail = s => typeof s === "string" && !/[\r\n]/.test(s);
const matches = (rx, s) => cleanTail(s) && rx.test(s);
function response(status, code = "", headers = {}) {
  return new Response(status === 204 ? null : JSON.stringify({code}), {
    status,headers:{"Content-Type":"application/json","Cache-Control":"private, no-store",
      "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",...headers}
  });
}
export function valid(d) {
  if (!d || typeof d !== "object" || Array.isArray(d) ||
      !sessionFields.every((name) => Object.hasOwn(d,name)) ||
      Object.keys(d).some((name) => !canonicalFields.includes(name)) ||
      (Object.hasOwn(d,"surface") && d.surface !== "shorts" && d.surface !== "regular") ||
      ["title","channel"].some((name) => Object.hasOwn(d,name) && !metadataValid(d[name]))) return false;
  if (!matches(uuid,d.id) || !matches(short,d.video) || !int(d.started,1577836800000,4102444800000) ||
      !int(d.revision,1,Number.MAX_SAFE_INTEGER) || !Array.isArray(d.events) ||
      !int(d.events.length,1,600) || d.events[0]?.[0] !== "open") return false;
  return d.events.every((row,i) => {
    if (!Array.isArray(row) || row.length !== 5) return false;
    const [kind,a,b,speed,wall] = row;
    if (![a,b].every(x=>int(x,0,604800000)) || !int(speed,0,16000) || !int(wall,0,86400000)) return false;
    if (kind === "watch") return b>a && speed>0 && wall>0;
    if (kind === "seek") return b!==a && speed===0 && wall===0;
    return states.has(kind) && a===b && speed===0 && (kind==="pause" || wall===0) &&
      (i===0)===(kind==="open") && (kind!=="end" || i===d.events.length-1);
  });
}
async function secureEqual(a,b) {
  const hashed = await Promise.all([a,b].map(s=>crypto.subtle.digest("SHA-256",enc.encode(s))));
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(hashed[0],hashed[1]);
  const [x,y]=hashed.map(h=>new Uint8Array(h)); let diff = 0;
  for(let j=0;j<x.length;j++) diff |= x[j]^y[j];
  return diff === 0;
}
// Keep field order identical to clients' sorted-key UTF-8 JSON. Missing metadata
// does not change the digest of a session written by an older client.
const canonical = (d) => JSON.stringify(d,canonicalFields);
const shaHex = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(s))),
  n=>n.toString(16).padStart(2,"0")).join("");
async function payload(req) {
  if ((req.headers.get("Content-Type")||"").split(";")[0].toLowerCase()!=="application/json")
    throw 415;
  if (!req.body) throw 400;
  if (Number(req.headers.get("Content-Length"))>128000) throw 413;
  const reader=req.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true,ignoreBOM:false});
  let bytes=0, body="";
  try {
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      bytes+=value.byteLength;
      if(bytes>128000) { try {await reader.cancel();} catch {} throw 413; }
      body+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(body+decoder.decode());
  } catch (e) { throw typeof e==="number" ? e : 400; }
  finally { reader.releaseLock(); }
}
function dbError(e) {
  const msg=String(e?.cause||e?.message||e);
  if (/SQLITE_FULL|database or disk is full|maximum (?:database )?size|database (?:size|storage) limit/i.test(msg))
    return response(507,"storage_full");
  if (/daily.*(?:read|write).*limit|(?:read|write).*daily.*limit|too many requests/i.test(msg))
    return response(429,"daily_limit",{"Retry-After":"3600"});
  return response(503,"storage_unavailable",{"Retry-After":"30"});
}
const thumbnailMaxBytes = 1_048_576;
async function fetchThumbnail(video) {
  try {
    // Do not forward request headers, credentials or the source page URL.
    const upstreamOptions = {
      method:"GET", redirect:/** @type {const} */ ("manual"), cache:/** @type {const} */ ("no-store"),
      referrerPolicy:"no-referrer", signal:AbortSignal.timeout(5000),headers:{Accept:"image/jpeg"},
    };
    const upstream = await fetch(`https://i.ytimg.com/vi/${video}/hqdefault.jpg`,upstreamOptions);
    if (upstream.status !== 200 || upstream.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "image/jpeg" ||
        Number(upstream.headers.get("Content-Length")) > thumbnailMaxBytes || !upstream.body) {
      if (upstream.body) await upstream.body.cancel();
      return response(502,"thumbnail_unavailable");
    }
    const reader = upstream.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      for (;;) {
        const {done,value} = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > thumbnailMaxBytes) {
          await reader.cancel();
          return response(502,"thumbnail_unavailable");
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk,offset); offset += chunk.byteLength; }
    if (length < 4 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255)
      return response(502,"thumbnail_unavailable");
    return new Response(bytes,{headers:{"Content-Type":"image/jpeg","Cache-Control":"private, no-store",
      "X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer",
      "Cross-Origin-Resource-Policy":"same-origin","Content-Security-Policy":"default-src 'none'; sandbox"}});
  } catch { return response(502,"thumbnail_unavailable"); }
}
// Only the browser dashboard and its images accept this cookie. The
// backup client and iPhone keep their existing, separate authentication.
const browserCookie = "__Host-ledger_view";
const rememberedSeconds = 30 * 86400;
const tabSeconds = 8 * 3600;
const cookieFlags = "; Path=/; Secure; HttpOnly; SameSite=Lax";
const clearBrowser = browserCookie + "=; Max-Age=0" + cookieFlags;
const hex = bytes => Array.from(bytes, n=>n.toString(16).padStart(2,"0")).join("");
const hmac = password => crypto.subtle.importKey("raw",enc.encode(password),
  {name:"HMAC",hash:"SHA-256"},false,["sign","verify"]);
const nowSeconds = () => Math.floor(Date.now()/1000);
const signedBits = (u,account,payload) => enc.encode("watch-ledger:view:v1|"+u.origin+"|"+account+"|"+payload);
async function newBrowserCookie(u,account,password,remember) {
  const payload=(nowSeconds()+(remember?rememberedSeconds:tabSeconds))+"."+hex(crypto.getRandomValues(new Uint8Array(16)));
  const mac=hex(new Uint8Array(await crypto.subtle.sign("HMAC",await hmac(password),signedBits(u,account,payload))));
  return browserCookie+"="+payload+"."+mac+cookieFlags+(remember?"; Max-Age="+rememberedSeconds:"");
}
async function browserSignedIn(req,u,account,password) {
  const cookies=(req.headers.get("Cookie")||"").split(";").map(v=>v.trim()).filter(v=>v.startsWith(browserCookie+"="));
  if(cookies.length!==1) return false;
  const raw=cookies[0].slice(browserCookie.length+1);
  if(!/^\d{10,11}\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(raw)) return false;
  const [expiry,nonce,mac]=raw.split(".");
  const now=nowSeconds();
  if(Number(expiry)<=now || Number(expiry)>now+rememberedSeconds) return false;
  const sig=Uint8Array.from(mac.match(/../g),x=>parseInt(x,16));
  return crypto.subtle.verify("HMAC",await hmac(password),sig,signedBits(u,account,expiry+"."+nonce));
}
function sameOriginForm(req,u) {
  return req.headers.get("Origin")===u.origin &&
    (!req.headers.has("Sec-Fetch-Site") || req.headers.get("Sec-Fetch-Site")==="same-origin");
}
function browserRedirect(cookie) {
  return new Response(null,{status:303,headers:{Location:"/","Set-Cookie":cookie,
    "Cache-Control":"private, no-store","Referrer-Policy":"no-referrer"}});
}
function signInPage(incorrect=false) {
  return new Response(`<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>視聴ログにログイン</title>
<meta name="theme-color" content="#101822">
<style>:root{color-scheme:dark;background:#0d121b;color:#eff5ff;font:17px system-ui}*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(ellipse at top,#203547,transparent 33rem);padding:clamp(1rem,8vw,4rem) 1rem}main{max-width:28rem;margin:auto;background:#162130;border:1px solid #36475e;border-radius:1.2rem;padding:clamp(1rem,5vw,2rem);box-shadow:0 1rem 2rem #060a1350}h1{font-size:clamp(1.5rem,7vw,2.1rem);margin:.75rem 0}.brand{color:#95f4d5;font-size:.82rem;font-weight:750;letter-spacing:.12em}label{display:block;margin:1rem 0;font-size:.94rem}input:not([type=checkbox]){width:100%;margin-top:.32rem;font:inherit;padding:.68rem;border-radius:.55rem;background:#0d1724;border:1px solid #556983;color:inherit}input[type=checkbox]{accent-color:#8cf1d0}button{width:100%;font:inherit;font-weight:700;padding:.67rem 1rem;border:0;border-radius:.55rem;background:#91ebcc;color:#0b2923}p{line-height:1.55;color:#b6c4d4;font-size:.89rem}[role=alert]{color:#ffc4b8}:focus-visible{outline:2px solid #8cf1d0;outline-offset:3px}</style>
<main><div class="brand" aria-hidden="true">▶ WATCH LEDGER</div><h1>視聴ログにログイン</h1>
${incorrect?'<p role="alert">ユーザー名かパスワードが違います。</p>':""}
<form action="/login" method="post">
<label>ユーザー名 <input name="username" autocomplete="username" autocapitalize="none" maxlength="64" required></label>
<label>パスワード <input name="password" type="password" autocomplete="current-password" maxlength="128" required></label>
<label><input type="checkbox" name="remember" value="yes"> このブラウザを30日間覚える</label>
<p>自分だけが使うブラウザで選んでください。ログアウトすると、このブラウザに保存したログインが消えます。</p>
<button>ログイン</button></form></main></html>`,{status:401,
  headers:{...pageHeaders,"Referrer-Policy":"same-origin"}});
}
async function loginForm(req,u,account,password) {
  if(!sameOriginForm(req,u)) return response(403,"origin");
  if((req.headers.get("Content-Type")||"").split(";")[0]!=="application/x-www-form-urlencoded" ||
     Number(req.headers.get("Content-Length"))>2048 || !req.body) return response(400,"invalid_login");
  const reader=req.body.getReader();
  const decoder=new TextDecoder();
  let size=0,body="";
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done) break;
      size+=value.length;
      if(size>2048) {await reader.cancel(); return response(400,"invalid_login");}
      body+=decoder.decode(value,{stream:true});
    }
  } catch {return response(400,"invalid_login");}
  finally {reader.releaseLock();}
  const form=new URLSearchParams(body+decoder.decode());
  if(form.getAll("username").length!==1 || form.getAll("password").length!==1 ||
     form.getAll("remember").length>1) return response(400,"invalid_login");
  const [userOK,passwordOK]=await Promise.all([secureEqual(form.get("username"),account),
    secureEqual(form.get("password"),password)]);
  if(!userOK||!passwordOK) return signInPage(true);
  return browserRedirect(await newBrowserCookie(u,account,password,form.get("remember")==="yes"));
}
const UPSERT = `INSERT INTO sessions (id,video,started,revision,body) VALUES (?,?,?,?,?)
  ON CONFLICT(id) DO UPDATE SET revision=excluded.revision, body=excluded.body
  WHERE sessions.revision<excluded.revision AND sessions.video=excluded.video
    AND sessions.started=excluded.started RETURNING id`;
export default {
 async fetch(req,env) {
  const u = new URL(req.url), auth=req.headers.get("Authorization")||"";
  const account=env.LEDGER_USER||"owner", password=env.LEDGER_PASSWORD, token=env.LEDGER_TOKEN;
  if(!matches(secret,password)||!matches(secret,token)||token===password ||
      !/^[A-Za-z0-9_.-]{1,64}$/.test(account) || !env.DB) return response(503,"not_configured");
  const db=env.DB;
  // Metadata-only check for safe local eviction. A failed check never proves a backup.
  if(u.pathname==="/api/v1/replica") {
    if(!auth.startsWith("Bearer ") || !(await secureEqual(auth.slice(7),token))) return response(401,"write_auth");
    if(req.method!=="GET") return response(405,"method",{Allow:"GET"});
    const id=u.searchParams.get("id"), revision=Number(u.searchParams.get("revision"));
    const video=req.headers.get("X-WatchLedger-Video"), at=Number(req.headers.get("X-WatchLedger-Started")),
          digest=req.headers.get("X-WatchLedger-Digest");
    if(!matches(uuid,id) || !int(revision,1,Number.MAX_SAFE_INTEGER) || !matches(short,video) ||
       !int(at,1577836800000,4102444800000) || !matches(digestPattern,digest))
      return response(400,"invalid_replica_request");
    try {
      const primary=typeof db.withSession==="function"?db.withSession("first-primary"):db;
      const row=await primary.prepare("SELECT video,started,revision,body FROM sessions WHERE id=? AND revision>=?").bind(id,revision).first();
      const sameIdentity=row && row.video===video && row.started===at;
      const present=sameIdentity && (row.revision > revision || await shaHex(canonical(JSON.parse(row.body)))===digest);
      return present ? response(204,null,{"X-WatchLedger-Replica":"verified"}) : response(404,"replica_not_verified");
    } catch(e) { return dbError(e); }
  }
  if(u.pathname==="/api/v1/session") {
    if(!auth.startsWith("Bearer ") || !(await secureEqual(auth.slice(7),token))) return response(401,"write_auth");
    if(req.method!=="POST") return response(405,"method",{Allow:"POST"});
    let d;
    try {d=await payload(req);} catch(e) {return response(typeof e==="number"?e:400,"invalid_body");}
    if(!valid(d)) return response(400,"invalid_session");
    try {
      const write=await db.prepare(UPSERT).bind(d.id,d.video,d.started,d.revision,canonical(d)).all();
      if(!write.results.length) {
        const current=await db.prepare("SELECT video,started,revision,body FROM sessions WHERE id=?").bind(d.id).first();
        if(!current || current.video!==d.video || current.started!==d.started) return response(409,"session_conflict");
        if(current.revision<d.revision) return response(503,"retry_revision");
        if(current.revision===d.revision && canonical(JSON.parse(current.body))!==canonical(d))
          return response(409,"revision_conflict");
      }
      const bytes=write.meta?.size_after, limit=Number(env.LEDGER_D1_LIMIT_BYTES);
      const quota=int(bytes,0,Number.MAX_SAFE_INTEGER) && int(limit,1,Number.MAX_SAFE_INTEGER)
        ? {"X-WatchLedger-D1-Used":String(bytes),"X-WatchLedger-D1-Limit":String(limit)} : {};
      return response(204,null,quota);
    } catch(e) { return dbError(e); }
  }
  if(u.pathname==="/login") {
    if(req.method!=="POST") return response(405,"method",{Allow:"POST"});
    return loginForm(req,u,account,password);
  }
  if(u.pathname==="/logout") {
    if(req.method!=="POST") return response(405,"method",{Allow:"POST"});
    if(!sameOriginForm(req,u)) return response(403,"origin");
    return browserRedirect(clearBrowser);
  }
  if(u.pathname==="/api/v1/backup") {
    if(!auth.startsWith("Basic ") || !(await secureEqual(auth.slice(6),btoa(account+":"+password))))
      return response(401,"read_auth",{"WWW-Authenticate":'Basic realm="Private watch ledger", charset="UTF-8"'});
  } else if(u.pathname==="/" || u.pathname==="/api/v1/thumbnail") {
    if(!(await browserSignedIn(req,u,account,password)))
      return u.pathname==="/" && req.method==="GET" ? signInPage() : response(401,"read_auth");
  } else {
    return response(404,"not_found");
  }
  if(req.method!=="GET") return response(405,"method",{Allow:"GET"});
  if(u.pathname==="/api/v1/thumbnail") {
    const video=u.searchParams.get("video"), fetchSite=req.headers.get("Sec-Fetch-Site");
    if(!matches(short,video) || video.length!==11 || u.searchParams.getAll("video").length!==1)
      return response(400,"invalid_video");
    if(fetchSite && fetchSite!=="same-origin") return response(403,"thumbnail_same_origin_only");
    return fetchThumbnail(video);
  }
  if(u.pathname==="/api/v1/backup") {
    const at=Number(u.searchParams.get("after")||"0"), id=u.searchParams.get("id")||"";
    const size=Number(u.searchParams.get("limit")||"50");
    if(!int(at,0,4102444800000) || (id!==""&&!matches(uuid,id)) || !int(size,1,50))
      return response(400,"invalid_cursor");
    try {
      const {results}=await db.prepare(
        "SELECT id,started,body FROM sessions WHERE (started,id) > (?,?) ORDER BY started,id LIMIT ?"
      ).bind(at,id,size+1).all();
      const rows=results.slice(0,size), last=rows.at(-1);
      const cursor=results.length>size ? {after:last.started,id:last.id} : null;
      const text=`{"version":1,"sessions":[${rows.map(x=>x.body).join(",")}],"next":${JSON.stringify(cursor)}}`;
      return new Response(text,{headers:{"Content-Type":"application/json","Cache-Control":"private, no-store",
        "X-Content-Type-Options":"nosniff"}});
    } catch(e) { return dbError(e); }
  }
  if(u.pathname==="/") {
    const options=dashboardOptions(u);
    if(!options) return response(400,"invalid_dashboard_filter");
    try {
      return new Response(renderDashboard(options,await readForDashboard(db,options)),
        {headers: {...(options.thumbnail ? thumbnailPageHeaders : pageHeaders),"Referrer-Policy":"same-origin"}});
    } catch(e) { return dbError(e); }
  }
  return response(404,"not_found");
 }
};
