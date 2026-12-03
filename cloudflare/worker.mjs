import {dashboardOptions, pageHeaders, readForDashboard, renderDashboard} from "./dashboard.mjs";
const short = /^[A-Za-z0-9_-]{11}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const secret = /^[A-Za-z0-9_-]{32,128}$/;
const digestPattern = /^[a-f0-9]{64}$/;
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
  if (!d || typeof d !== "object" || Object.keys(d).sort().join() !== "events,id,revision,started,video") return false;
  if (!matches(uuid,d.id) || !matches(short,d.video) || !int(d.started,1577836800000,4102444800000) ||
      !int(d.revision,1,Number.MAX_SAFE_INTEGER) || !Array.isArray(d.events) ||
      !int(d.events.length,1,600) || d.events[0]?.[0] !== "open") return false;
  return d.events.every((row,i) => {
    if (!Array.isArray(row) || row.length !== 5) return false;
    const [kind,a,b,speed,wall] = row;
    if (![a,b].every(x=>int(x,0,604800000)) || !int(speed,0,16000) || !int(wall,0,86400000)) return false;
    if (kind === "watch") return b>a && speed>0 && wall>0;
    if (kind === "seek") return b!==a && speed===0 && wall===0;
    return states.has(kind) && a===b && speed===0 && wall===0 &&
      (i===0)===(kind==="open") && (kind!=="end" || i===d.events.length-1);
  });
}
async function secureEqual(a,b) {
  const hashed = await Promise.all([a,b].map(s=>crypto.subtle.digest("SHA-256",enc.encode(s))));
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(...hashed);
  const [x,y]=hashed.map(h=>new Uint8Array(h)); let diff = 0;
  for(let j=0;j<x.length;j++) diff |= x[j]^y[j];
  return diff === 0;
}
const canonical = (d) => JSON.stringify(d,["events","id","revision","started","video"]);
const shaHex = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",enc.encode(s))),
  n=>n.toString(16).padStart(2,"0")).join("");
async function payload(req) {
  if ((req.headers.get("Content-Type")||"").split(";")[0].toLowerCase()!=="application/json")
    throw 415;
  if (!req.body) throw 400;
  if (Number(req.headers.get("Content-Length"))>128000) throw 413;
  const reader=req.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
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
  if(!auth.startsWith("Basic ") || !(await secureEqual(auth.slice(6),btoa(account+":"+password))))
    return response(401,"read_auth",{"WWW-Authenticate":'Basic realm="Private watch ledger", charset="UTF-8"'});
  if(req.method!=="GET") return response(405,"method",{Allow:"GET"});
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
      return new Response(renderDashboard(options,await readForDashboard(db,options)),{headers:pageHeaders});
    } catch(e) { return dbError(e); }
  }
  return response(404,"not_found");
 }
};
