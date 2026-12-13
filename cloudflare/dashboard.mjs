const JST = 9 * 3600_000;
const DAY = 24 * 3600_000;
const MAX_ROWS = 1000;
const MAX_TEXT = 1_000_000;
const surfaceLabel = (surface) => surface === "shorts" ? "ショート画面" : surface === "regular" ? "通常プレイヤー" : "不明";
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const views = [["all","すべて"],["regular","通常動画"],["shorts","ショート"],["video","動画別"]];
const fmt = new Intl.NumberFormat("ja-JP", {maximumFractionDigits: 1});
const clock = (ms) => new Date(ms + JST).toISOString().slice(0, 16).replace("T", " ");
const duration = (ms) => ms < 60_000 ? fmt.format(ms / 1000) + "秒" :
    fmt.format(ms / 60_000) + "分";
const e = (s) => String(s).replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[ch]);
export const pageHeaders = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
};
export const thumbnailPageHeaders = {
    ...pageHeaders,
    "Content-Security-Policy": pageHeaders["Content-Security-Policy"] + "; img-src 'self'",
};

export async function readForDashboard(db, {since, video, join}) {
    const primary = typeof db.withSession === "function" ? db.withSession("first-primary") : db;
    const adjacency = join ? `, (SELECT prev.id FROM sessions AS prev
        WHERE (prev.started,prev.id)<(cur.started,cur.id) ORDER BY prev.started DESC,prev.id DESC LIMIT 1) AS previous_id` : "";
    const sql = `SELECT cur.id,cur.started,cur.body${adjacency} FROM sessions AS cur WHERE cur.started>=? ${video ? "AND cur.video=? " : ""}
        AND (cur.started,cur.id)<(?,?) ORDER BY cur.started DESC,cur.id DESC LIMIT 40`;
    const previous = new Map();
    const sessions = [];
    let before = 4102444800001, cursor = "", chars = 0;
    for (;;) {
        const args = video ? [since, video, before, cursor] : [since, before, cursor];
        const {results} = await primary.prepare(sql).bind(...args).all();
        if (results.length === 0) break;
        for (const row of results) {
            chars += row.body.length;
            if (sessions.length >= MAX_ROWS || chars > MAX_TEXT)
                return {sessions, partial: true, previous};
            sessions.push(JSON.parse(row.body));
            if (row.previous_id) previous.set(row.id,row.previous_id);
        }
        if (results.length < 40) break;
        ({started: before, id: cursor} = results.at(-1));
    }
    return {sessions, partial: false, previous};
}

// Coalesce the spans of a single forward pass before counting coverage.
function mergedSpans(spans) {
    const result = [];
    for (const [a,b] of spans.sort((a,b) => a[0]-b[0] || a[1]-b[1])) {
        const last = result.at(-1);
        if (last && a <= last[1]) last[1] = Math.max(last[1],b);
        else result.push([a,b]);
    }
    return result;
}

export function summarizeDashboard(sessions, detail) {
    const videos = new Map(), speeds = new Map(), days = new Map(), metadata = new Map();
    const playback = [], events = new Map(), repeats = [], speedSpans = new Map();
    const put = (map, key, value) => map.set(key, (map.get(key) || 0) + value);
    const totals = {watched: 0, opened: 0, wall: 0};
    for (const s of sessions) {
        const v = videos.get(s.video) || {wall: 0, span: 0, watched: 0, opened: 0};
        for (const key of ["title", "channel"]) {
            if (typeof s[key] !== "string" || !s[key].trim()) continue;
            const labels = metadata.get(s.video) ?? {};
            const prior = labels[key];
            if (!prior || prior.started < s.started || (prior.started === s.started && prior.id < s.id)) {
                labels[key] = {started: s.started, id: s.id, text:s[key]};
                metadata.set(s.video, labels);
            }
        }
        let wall = 0, span = 0, jumps = 0;
        let pass = [];
        const finishPass = () => {
            for (const [a,b] of mergedSpans(pass)) { put(events, a, 1); put(events, b, -1); }
            pass = [];
        };
        for (const [kind, a, b, rate, ms] of s.events) {
            if (kind === "watch") {
                wall += ms; span += b - a;
                put(speeds, rate, ms);
                if (detail) {
                    pass.push([a,b]);
                    if (!speedSpans.has(rate)) speedSpans.set(rate, []);
                    speedSpans.get(rate).push([a,b]);
                }
            } else if (kind === "seek") {
                ++jumps;
                if (detail && b < a) finishPass();
            }
        }
        if (detail) finishPass();
        const key = wall ? "watched" : "opened";
        ++v[key]; ++totals[key]; totals.wall += wall; v.wall += wall; v.span += span;
        videos.set(s.video, v);
        if (wall) {
            put(days, clock(s.started).slice(0, 10), wall);
            playback.push({video:s.video, started:s.started, wall});
        }
        if (detail && repeats.length < 100) repeats.push({started:s.started, wall, span, jumps, surface:s.surface});
    }
    const edges = [], outgoing = new Map(), ties = new Map(), pairs = new Map();
    if (!detail) {
        playback.sort((a,b) => a.started - b.started);
        for (const s of playback) put(ties, s.started, 1);
        for (let i = 1; i < playback.length; ++i) {
            const a = playback[i-1], b = playback[i];
            const dt = b.started - a.started;
            if (ties.get(a.started) === 1 && ties.get(b.started) === 1 && dt >= a.wall && dt <= 30 * 60_000) {
                put(outgoing, a.video, 1);
                put(pairs, a.video + " " + b.video, 1);
            }
        }
        for (const [key, count] of pairs) {
            const [from,to] = key.split(" ");
            edges.push({from,to,count,n:outgoing.get(from)});
        }
        edges.sort((a,b) => b.count - a.count || (b.count / b.n) - (a.count / a.n));
    }
    let prev, count = 0, unique = 0, repeated = 0;
    const heat = [], viewed = [], single = [];
    for (const [point, delta] of [...events.entries()].sort((a,b) => a[0]-b[0])) {
        if (count > 0) {
            unique += point-prev;
            const lastView = viewed.at(-1);
            if (lastView && lastView[1] === prev) lastView[1] = point;
            else viewed.push([prev,point]);
            if (count === 1 && point > prev) {
                const last = single.at(-1);
                if (last && last[1] === prev) last[1] = point;
                else single.push([prev,point]);
            }
            if (count >= 2 && point > prev) {
                repeated += point-prev;
                const last = heat.at(-1);
                if (last && last[1] === prev && last[2] === count) last[1] = point;
                else heat.push([prev,point,count]);
            }
        }
        prev = point; count += delta;
    }
    for (const [rate,spans] of speedSpans) speedSpans.set(rate, mergedSpans(spans));
    return {totals, videos, speeds, days, edges, repeats, heat, unique, repeated, metadata, viewed, single, speedSpans};
}

export function dashboardOptions(url, now = Date.now()) {
    const range = url.searchParams.get("range") ?? "30";
    const video = url.searchParams.get("video") ?? "";
    const thumb = url.searchParams.get("thumbnail");
    const session = url.searchParams.get("session") ?? "";
    const join = url.searchParams.get("join");
    const view = url.searchParams.get("view") ?? "video";
    const q = (url.searchParams.get("q") ?? "").trim();
    if (!["30","90","365","all"].includes(range) ||
        (video && (video.length !== 11 || !VIDEO_ID.test(video))) ||
        (thumb !== null && thumb !== "1") || (session && (!video || !SESSION_ID.test(session) || session.length !== 36)) ||
        (join !== null && (join !== "1" || !session)) ||
        !views.some(([key])=>view===key) || q.length>120) return null;
    const since = range === "all" ? 0 : Math.floor((now + JST) / DAY) * DAY - JST - (Number(range)-1)*DAY;
    return {range, video, since, thumbnail: thumb === "1", session, view, q, join:join==="1"};
}
const esc = e;
const empty = '<p class="quiet">この期間の記録はありません。</p>';
const css = `
:root{color-scheme:light dark;--paper:#fff;--fg:#0f0f0f;--ink:#606060;--line:#e7e7e7;--fill:#f2f2f2;--selected:#171717;--selected-text:#fff;--focus:#1267bc;--accent:#1267bc;--track:#e9e9eb;--warning:#fff4d4;background:var(--paper);color:var(--fg);font:16px system-ui,-apple-system,BlinkMacSystemFont,sans-serif}
@media(prefers-color-scheme:dark){:root{--paper:#0f0f0f;--fg:#f5f5f5;--ink:#b4b4b4;--line:#343434;--fill:#252525;--selected:#f0f0f0;--selected-text:#141414;--focus:#7eb9ff;--accent:#7eb9ff;--track:#333338;--warning:#37290a}}
*{box-sizing:border-box}body{margin:0}main{max-width:48rem;margin:auto;padding:0 clamp(.9rem,3.2vw,1.6rem) max(1.5rem,env(safe-area-inset-bottom,0px))}
header{padding:1rem 0 .8rem}h1,h2,h3,p{margin:0}h1{font-size:1.42rem;line-height:1.3}h2{font-size:1.05rem;line-height:1.35}h3{font-size:.98rem;margin-top:.8rem}
p{line-height:1.5}.quiet,th{color:var(--ink)}a{color:inherit}button,select,input{font:inherit;color:inherit}
button,.button,select{min-height:2.55rem;border:0;border-radius:.55rem;background:var(--fill);padding:.44rem .75rem}button,summary{cursor:pointer}input[type=search]{width:100%;min-width:0;min-height:2.65rem;border:0;border-radius:.65rem;background:var(--fill);padding:.5rem .75rem}
a:focus-visible,button:focus-visible,summary:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid var(--focus);outline-offset:3px}
section{margin:1.28rem 0}section h2{margin-bottom:.52rem}section p{margin:.35rem 0}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(8rem,1fr));gap:.5rem;margin:.7rem 0}.card{background:var(--fill);border-radius:.55rem;padding:.65rem}.card span{display:block;color:var(--ink);font-size:.79rem}.card strong{font-size:1.17rem;overflow-wrap:anywhere}
.warning{background:var(--warning);padding:.65rem;border-radius:.5rem;margin:.4rem 0}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums}td,th{padding:.55rem .4rem;border-bottom:1px solid var(--line);vertical-align:top}td:not(:first-child),th:not(:first-child){text-align:right}
meter{width:100%;min-width:2rem;height:1rem;accent-color:var(--accent)}
footer{color:var(--ink);font-size:.82rem;margin:1.5rem 0 0}
`;
const timelineCss = `
.timeline{margin:0}.timeline-list{display:grid;gap:.68rem;margin:.85rem 0 .45rem}
.timeline-row,.timeline-axis{display:grid;grid-template-columns:4.25rem minmax(0,1fr);gap:.5rem;align-items:center}.timeline-label{font-size:.87rem;font-weight:650}
.timeline-row svg{width:100%;height:.83rem;display:block;background:var(--track);border-radius:999px}
.timeline-axis-scale{display:flex;justify-content:space-between;gap:.3rem;color:var(--ink);font-size:.74rem;font-variant-numeric:tabular-nums}
.timeline-axis-title{text-align:right;font-size:.76rem;color:var(--ink);margin:.28rem 0 .65rem}.timeline .quiet{font-size:.84rem}
.timeline details{border-top:1px solid var(--line);padding-top:.75rem}.timeline summary{font-weight:650}
.legend{display:flex;flex-wrap:wrap;gap:.4rem .8rem;margin-left:4.75rem;color:var(--ink);font-size:.8rem}
.repeat-note{margin-left:4.75rem!important}
.legend span::before{content:"";display:inline-block;width:.68rem;height:.68rem;border-radius:.18rem;background:var(--swatch);margin-right:.26rem}
`;
const section = (title, body, note = "", id = "") => `<section${id ? ` id="${id}"` : ""}><h2>${e(title)}</h2>${note ? `<p class="quiet">${e(note)}</p>` : ""}${body}</section>`;
const table = (labels, rows) => rows.length ?
    `<div class="scroll"><table><thead><tr>${labels.map(x => `<th scope="col">${e(x)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : empty;
const card = (label,value) => `<div class="card"><span>${e(label)}</span><strong>${e(value)}</strong></div>`;
const videoLabel = (metadata,v) => metadata.get(v)?.title?.text || v;
const channelLabel = (metadata,v) => metadata.get(v)?.channel?.text || "";
const videoLink = (range, v, metadata, channel = false) =>
    `<a href="/?range=${esc(range)}&amp;video=${esc(encodeURIComponent(v))}">${e(videoLabel(metadata,v))}</a>` +
    (channel && channelLabel(metadata,v) ? `<small class="video-channel">${e(channelLabel(metadata,v))}</small>` : "");
// Media positions are kept exact in the tables, even on long recordings.
function mediaTime(ms) {
    const mins = Math.floor(ms / 60_000), secs = Math.floor(ms / 1000) % 60;
    const fraction = ms % 1000;
    return mins + ":" + String(secs).padStart(2,"0") +
        (fraction ? "." + String(fraction).padStart(3,"0").replace(/0+$/,"") : "");
}
const rateName = rate => String(rate / 1000) + "×";

function chartSpans(spans, end) {
    // Keep the page size bounded even when someone has watched thousands of disjoint spans.
    // On a very fragmented lane, mark each touched bin; exact ranges remain separately available.
    if (spans.length <= 180) return {spans, approximate:false};
    const width = end / 180, seen = new Uint8Array(180);
    for (const [a,b] of spans)
        seen.fill(1,Math.floor(a / width),Math.min(180,Math.ceil(b / width)));
    return {spans:mergedSpans(Array.from(seen,(on,i) => on ? [i*width,(i+1)*width] : null).filter(Boolean)),approximate:true};
}
function timelineRow(label, spans, end, colour) {
    const c = chartSpans(spans,end);
    const x = n => (Math.min(end,n) / end * 1000).toFixed(5);
    const bars = c.spans.map(([a,b]) => `M${x(a)} 0H${x(b)}V12H${x(a)}Z`).join("");
    return `<div class="timeline-row"><span class="timeline-label">${e(label)}</span><svg aria-hidden="true" viewBox="0 0 1000 12" preserveAspectRatio="none"><path fill="${colour}" d="${bars}"/></svg></div>`;
}
const repeatColours = ["#008689","#1967d2"];
const repeatColour = (count,max) => {
    if (max < 4) return repeatColours[count-2];
    if (count === 0) return "#d7dbe2";
    // Sample the hue wheel without duplicating its first colour at the end.
    const hue = (570 - 360*(count-1)/max) % 360;
    return "hsl(" + hue.toFixed(4) + ",76%,50%)";
};
function repeatLegend(max) {
    if (max < 4) return [2,3].filter(n=>n<=max);
    if (max <= 5) return Array.from({length:max+1},(_,i)=>i);
    return [0,1,Math.round(max/2),max];
}
const speedColour = rate => rate>=2000?"#d63b4b":rate>1000?"#d76d2e":rate<1000?"#527abf":"#797d85";
function renderTimeline({viewed,heat,single,speedSpans,speeds},cumulative) {
    const end = viewed.at(-1)?.[1];
    if (!end) return section("動画内の再生タイムライン",empty,"","timeline");
    const rates = [...speedSpans.keys()];
    const shownRates = rates.length > 10
        ? [...new Set([...(rates.includes(2000) ? [2000] : []),
            ...rates.sort((a,b) => speeds.get(b)-speeds.get(a)).slice(0,9)])].sort((a,b) => a-b)
        : rates.sort((a,b) => a-b);
    const max = heat.reduce((n,span)=>Math.max(n,span[2]),0);
    const dynamic = max >= 4;
    const byCount = new Map();
    if (dynamic && single.length) byCount.set(1,single);
    for (const [a,b,count] of heat) {
        if (!byCount.has(count)) byCount.set(count,[]);
        byCount.get(count).push([a,b]);
    }
    const approximate = shownRates.some(rate=>speedSpans.get(rate).length>180);
    const x = n => (Math.min(end,n)/end*1000).toFixed(5);
    const paths = Array.from(byCount,([count,spans])=>
        `<path data-count="${count}" fill="${repeatColour(count,max)}" d="${spans.map(([a,b])=>`M${x(a)} 0H${x(b)}V12H${x(a)}Z`).join("")}"><title>${count}回</title></path>`).join("");
    const repeatRow = !max ? "" : `<div class="timeline-row"><span class="timeline-label">${dynamic ? "再生回数" : "見直し"}</span><svg role="img" aria-label="${dynamic ? `再生回数、0回から最多${max}回` : "繰り返し再生した区間"}" viewBox="0 0 1000 12" preserveAspectRatio="none">${dynamic ? `<path data-count="0" fill="${repeatColour(0,max)}" d="M0 0H1000V12H0Z"><title>0回</title></path>` : ""}${paths}</svg></div>
        <div class="legend">${repeatLegend(max).map(n=>`<span style="--swatch:${repeatColour(n,max)}">${n}回</span>`).join("")}</div>
        ${dynamic ? `<p class="quiet repeat-note">${cumulative ? "この動画の表示中の履歴" : "この視聴回"}で最多${max}回。色相は1回ごとに変わります。</p>` : ""}`;
    const exactRates = shownRates.slice().sort((a,b) => Number(b===2000)-Number(a===2000) || a-b);
    const details = exactRates.map(rate => {
        const spans = speedSpans.get(rate);
        return `<h3>${e(rateName(rate))}</h3>` + table(["開始","終了"],spans.slice(0,150).map(([a,b]) => [mediaTime(a),mediaTime(b)])) +
            (spans.length > 150 ? `<p class="quiet">最初の150区間のみ表示（全${spans.length}区間）。</p>` : "");
    }).join("");
    return section("動画内の再生タイムライン",
        `<figure class="timeline"><figcaption class="quiet">横軸は動画内の位置。右端は記録上もっとも先まで再生した位置で、動画の終了とは限りません。同じ位置を異なる速度で見た場合は、両方の行に色が付きます。</figcaption>
        <div class="timeline-list">${repeatRow}${shownRates.map(rate=>timelineRow(rateName(rate),speedSpans.get(rate),end,speedColour(rate))).join("")}</div>
        <div class="timeline-axis" aria-hidden="true"><span></span><div class="timeline-axis-scale"><span>0:00</span><span>${mediaTime(Math.round(end/2))}</span><span>${mediaTime(end)}</span></div></div>
        <p class="timeline-axis-title">動画内の位置（分:秒）</p>
        ${approximate ? '<p class="quiet">細かい区間が多い行は、色をまとめて表示しています。</p>' : ""}
        ${shownRates.length < rates.length ? '<p class="quiet">速度は再生時間が長いものを中心に表示しています。</p>' : ""}
        <details><summary>速度別の正確な区間を見る</summary>${details}</details></figure>`,"","timeline");
}

function renderPlaybackTrajectory(events) {
    const colours={normal:"#4a78e4",fast:"#c77b14",slow:"#7b62bf",forward:"#288444",back:"#c74483",pause:"#77808d",gap:"var(--ink)"};
    const time=ms=>Math.floor(ms/60000)+":"+String(Math.floor(ms/1000)%60).padStart(2,"0");
    const segments=[], ticks=new Set(), pauses=[];
    let elapsed=0, position=0, previous=null, pending=false;
    for (const [kind,a,b,rate,wall] of events) {
        if (kind==="open") { if(previous===null) previous=a; continue; }
        if (kind==="unknown" || kind==="waiting" || kind==="gap") { pending=true; continue; }
        if (kind==="play" || kind==="end") continue;
        if (previous!==null && (pending || Math.abs(a-previous)>=1000)) {
            segments.push([elapsed,previous,elapsed,a,"gap",0]);
            position=Math.max(position,previous);
        }
        pending=false;
        previous=b;
        if (kind==="watch" && wall>0) {
            segments.push([elapsed,a,elapsed+wall,b,rate===1000?"normal":rate>1000?"fast":"slow",rate]);
            elapsed+=wall;
        } else if (kind==="seek" && a!==b) segments.push([elapsed,a,elapsed,b,b>a?"forward":"back",0]);
        else if (kind==="pause") {
            const display=Math.min(wall,10000);
            segments.push([elapsed,a,elapsed+display,a,"pause",wall]);
            if(wall>0) pauses.push([a,wall]);
            elapsed+=display;
        }
        else continue;
        position=Math.max(position,a,b);
    }
    if (pending && previous!==null) { segments.push([elapsed,previous,elapsed,previous,"gap",0]); position=Math.max(position,previous); }
    if (!segments.length)
        return '<section id="trajectory"><h2>視聴軌跡</h2><p class="quiet">この回には再生位置の移動が記録されていません。</p></section>';
    const limit=v=>{const target=Math.max(4000,v)/4;const unit=10**Math.floor(Math.log10(target));const step=unit*([1,2,2.5,5,10].find(n=>n*unit>=target)??10);return Math.ceil(Math.max(v,4000)/step)*step;};
    const xmax=limit(elapsed),ymax=limit(position);
    const x=t=> +(52+t/xmax*478).toFixed(2), y=p=> +(202-p/ymax*174).toFixed(2);
    const used=new Set(segments.map(s=>s[4]));
    const labels={normal:"等速",fast:"倍速",slow:"低速",forward:"スキップ",back:"巻き戻し",pause:"一時停止",gap:"記録が途切れた／不明"};
    const grid=Array.from({length:5},(_,i)=>{
        const X=x(xmax*i/4),Y=y(ymax*i/4);
        return `<path d="M${X} 28V202M52 ${Y}H530" stroke="currentColor" opacity=".18" stroke-dasharray="3 4"/><text x="${X}" y="221" text-anchor="middle">${time(xmax*i/4)}</text><text x="45" y="${Y+4}" text-anchor="end">${time(ymax*i/4)}</text>`;
    }).join("");
    const compressed=pauses.some(([,n])=>n>=10000);
    const plotted=segments.map(([a,p,b,q,k,rate])=>{
        const X=x(a),Y=y(p),xx=x(b),yy=y(q),stroke=colours[k];
        if(k==="gap"){
            const top=Math.min(Y,yy),bottom=Math.max(Y,yy);
            return `<g data-gap="1"><title>この間は観測できず、停止・再生・シークの区別は不明</title><path d="M${X} ${top}V${bottom}" fill="none" stroke="${stroke}" stroke-width="1.5" stroke-dasharray="2 4"/><circle cx="${X}" cy="${Y}" r="3" fill="var(--paper)" stroke="${stroke}"/><circle cx="${X}" cy="${yy}" r="3" fill="var(--paper)" stroke="${stroke}"/></g>`;
        }
        if(k==="pause") {
            if(!rate) return `<circle cx="${X}" cy="${Y}" r="4" fill="${stroke}"><title>一時停止（長さ不明）</title></circle>`;
            // On a long video a capped 10s pause is ~1px wide; keep a visible
            // minimum horizontal segment (display only, totals unchanged).
            const endX=Math.min(530,Math.max(xx,X+10));
            const mid=(X+endX)/2, w=Math.min(10,(endX-X)*.8);
            const path=rate<10000 ? `M${X} ${Y}H${endX}` :
                `M${X} ${Y}H${mid-w/2}q${w/4} -7 ${w/2} 0t${w/2} 0H${endX}`;
            const label=rate>=10000 ? time(rate) : (rate/1000).toFixed(1)+"秒";
            return `<path data-pause-ms="${rate}" d="${path}" fill="none" stroke="${stroke}" stroke-width="2.8"><title>停止 ${label}${rate>=10000?"（省略）":""}</title></path><text x="${mid}" y="${Y<46?Y+19:Y-10}" fill="${stroke}" text-anchor="middle">${label}</text>`;
        }
        if(rate>0){
            const key=rate+":"+Math.floor(a/xmax*12);
            const show=xx-X>=25&&!ticks.has(key);
            if(show)ticks.add(key);
            return `<path d="M${X} ${Y}L${xx} ${yy}" fill="none" stroke="${stroke}" stroke-width="3" stroke-linecap="round"><title>${rate/1000}×</title></path>${show?`<text x="${(X+xx)/2}" y="${(Y+yy)/2-5}" fill="${stroke}" text-anchor="middle">${rate/1000}×</text>`:""}`;
        }
        const d=q>p?5:-5;
        return `<path d="M${X} ${Y}V${yy}" fill="none" stroke="${stroke}" stroke-width="2" stroke-dasharray="4 3"><title>${labels[k]} ${q>p?"+":""}${(q-p)/1000}秒</title></path><path d="M${X-4} ${yy+d}L${X} ${yy}l4 ${d}" fill="none" stroke="${stroke}" stroke-width="2"/>`;
    }).join("");
    return `<section id="trajectory"><h2>視聴軌跡</h2><div class="quiet" style="display:flex;gap:.25rem .7rem;flex-wrap:wrap;margin:.5rem 0;font-size:.85rem">${Object.entries(labels).filter(([k])=>used.has(k)).map(([k,label])=>`<span><span style="color:${colours[k]}">●</span> ${label}</span>`).join("")}</div><svg role="img" aria-label="横軸は再生した時間、縦軸は動画内の位置" viewBox="0 0 548 252" style="width:100%;display:block;color-scheme:light dark;font:16px system-ui;color:var(--ink)" fill="currentColor"><text x="52" y="15">動画内の位置</text>${grid}<path d="M52 28V202H530" fill="none" stroke="currentColor" opacity=".6"/>${plotted}<text x="290" y="244" text-anchor="middle">${compressed?"表示上の経過時間（長い停止は省略）":pauses.length?"記録上の経過時間":"再生した時間（停止時間を除く）"}</text></svg><p class="quiet">${compressed?"10秒以上の停止は省略波線で、実際に記録した長さを表示します。":""}長さが分からない停止は点で表示します。${used.has("gap")?"白抜きの点と灰色の点線は記録が不明な区間。再生時間には足していません。":""}</p></section>`;
}

// Operates only on display; saved sessions and cumulative pass counts are untouched.
function joinedView(selected,sessions,previous) {
    const rows=[...sessions].sort((a,b)=>a.started-b.started||a.id.localeCompare(b.id));
    const canJoin=(a,b)=>{
        if(!a||!b||a.video!==b.video||previous.get(b.id)!==a.id||b.started<=a.started) return false;
        if(!a.events.some(x=>x[0]==="watch")||!b.events.some(x=>x[0]==="watch")) return false;
        if(a.surface&&b.surface&&a.surface!==b.surface) return false;
        const observed=a.events.reduce((sum,[kind,,,,ms])=>sum+((kind==="watch"||kind==="pause")?ms:0),0);
        const offset=b.started-a.started-observed;
        return offset>=0&&offset<=300000;
    };
    let left=rows.indexOf(selected), right=left;
    while(right-left<7&&canJoin(rows[left-1],rows[left])) left--;
    while(right-left<7&&canJoin(rows[right],rows[right+1])) right++;
    return rows.slice(left,right+1);
}

const appStyles = `
.top{display:grid;grid-template-columns:1fr minmax(0,2fr) 1fr;align-items:center;gap:.4rem;min-height:3rem}
.top h1{text-align:center;font-size:1.18rem;white-space:nowrap}.top .back{justify-self:start}.top form{justify-self:end}
.top button,.top .back{font-size:.78rem;min-height:2.35rem;text-decoration:none;display:inline-flex;align-items:center}
.search{display:flex;align-items:stretch;gap:.45rem;margin:.55rem 0 .7rem}
.chips{display:flex;gap:.4rem;flex-wrap:wrap;align-items:center;margin:.55rem 0 .75rem}.chips a{display:inline-flex;align-items:center;min-height:2.35rem;padding:.27rem .72rem;border-radius:.54rem;background:var(--fill);font-size:.86rem;font-weight:650;text-decoration:none;white-space:nowrap}
.chips a[aria-current]{background:var(--selected);color:var(--selected-text)}
.manage{font-size:.83rem;color:var(--ink);margin-top:.55rem}.manage summary{width:max-content;max-width:100%;min-height:2.2rem;padding:.42rem 0}
.manage form,.actions{display:flex;align-items:center;flex-wrap:wrap;gap:.45rem;margin:.35rem 0 .55rem}.manage button,.manage select,.actions button{font-size:.84rem}
.description{margin:.55rem 0}.description span{font-size:.85rem}.title{font-size:clamp(1.25rem,5vw,1.8rem);line-height:1.32;overflow-wrap:anywhere}.title+small{display:block;color:var(--ink);margin-top:.18rem;overflow-wrap:anywhere}
.app-videos{margin:0;padding:0;list-style:none}.app-videos li+li{border-top:1px solid var(--line)}.app-videos a{min-height:3.8rem;display:grid;grid-template-columns:clamp(7.25rem,43vw,10rem) minmax(0,1fr) .75rem;align-items:center;gap:.72rem;padding:.5rem 0;text-decoration:none}
.app-videos a:is(:hover,:focus-visible){background:var(--fill)}.app-videos .name{min-width:0;font-weight:650;overflow-wrap:anywhere;line-height:1.22}.app-videos .row-title{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}.app-videos small{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.app-videos small{display:block;font-size:.77rem;color:var(--ink);font-weight:400;line-height:1.24;margin-top:.12rem}
.thumb-frame,.art{width:100%;aspect-ratio:16/9;border-radius:.5rem;overflow:hidden;background:var(--fill)}
.thumb-frame{position:relative;display:block}.thumb-frame img{position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:cover}
.art{color:var(--ink);display:grid;place-items:center;font-size:.9rem}
.cover{width:min(100%,20rem);margin:0 0 .65rem}
.detail-figure{margin:.65rem 0}.scope.chips{margin-bottom:.9rem}.day-heading{color:var(--ink);font-size:.88rem;margin:1.05rem 0 .25rem}
.activity{border-top:1px solid var(--line);padding-top:.6rem;margin-top:1.25rem}.activity>summary{font-size:.92rem;font-weight:650;padding:.35rem 0}
@media(max-width:370px){.chips{gap:.3rem}.chips a{padding:.25rem .52rem;font-size:.8rem}.app-videos a{gap:.5rem}.top{grid-template-columns:auto 1fr auto}}
`;
const labels = {regular:"通常動画",shorts:"ショート"};
const wallOf = s => s.events.reduce((sum,[kind,,,,wall])=>sum+(kind==="watch"?wall:0),0);
function pathFor(opts, changes={}) {
    const o={...opts,...changes};
    const p=new URLSearchParams({range:o.range});
    for (const k of ["video","session","view","q","thumbnail"]) {
        const v=k==="thumbnail"?(o[k]?"1":""):o[k];
        if (v && !(k==="view" && v==="video")) p.set(k,v);
    }
    if(o.session&&o.join) p.set("join","1");
    return "/?"+p;
}
const href = (o, change) => e(pathFor(o,change));
const hidden = (n,v) => v ? `<input type="hidden" name="${n}" value="${e(v)}">` : "";
function thumb(id, detail=false) {
    return VIDEO_ID.test(id) && id.length===11 ?
        `<span class="thumb-frame${detail?' cover':''}"><img src="/api/v1/thumbnail?video=${e(id)}" alt="" ${detail?'':'loading="lazy" '}decoding="async" referrerpolicy="no-referrer" width="320" height="180"></span>` : "";
}
function appRow(opts, metadata, id, desc, session="") {
    const channel=channelLabel(metadata,id);
    return `<li><a href="${href(opts,{video:id,session})}">${(opts.thumbnail&&thumb(id))||'<span class="art" aria-hidden="true">▶</span>'}<span class="name"><span class="row-title">${e(videoLabel(metadata,id))}</span>${channel?`<small>${e(channel)}</small>`:""}<small>${e(desc)}</small></span><span aria-hidden="true">›</span></a></li>`;
}
function appVideos(options, sessions, stats) {
    const {metadata,videos}=stats;
    const needle=options.q.normalize("NFKC").toLocaleLowerCase("ja");
    const ordered=[...sessions].sort((a,b)=>b.started-a.started||String(b.id).localeCompare(String(a.id)));
    const matches=id=>!needle||[videoLabel(metadata,id),channelLabel(metadata,id),id].some(v=>v.normalize("NFKC").toLocaleLowerCase("ja").includes(needle));
    const found=ordered.filter(s=>matches(s.video)&&(!labels[options.view]||s.surface===options.view));
    if(!found.length) return `<p class="quiet">${needle?"一致する履歴がありません。":"この期間の記録はありません。"}</p>`;
    if(options.view==="video"){
        const ids=[...new Set(found.map(s=>s.video))];
        return `<h2 class="day-heading">動画ごとの履歴</h2><ul class="app-videos">${ids.slice(0,150).map(id=>{
            const st=videos.get(id);return appRow(options,metadata,id,`${duration(st.wall)} · ${st.watched+st.opened}回の記録`);
        }).join("")}</ul>${ids.length>150?'<p class="quiet">最近の150動画まで表示。検索で絞り込めます。</p>':""}`;
    }
    let last="", body="";
    for(const s of found.slice(0,150)){
        const [day,time]=clock(s.started).split(" ");
        if(day!==last){if(last)body+="</ul>";body+=`<h2 class="day-heading">${e(day)}</h2><ul class="app-videos">`;last=day;}
        const wall=wallOf(s);
        body+=appRow(options,metadata,s.video,`${time} · ${wall?duration(wall):"開いただけ"} · ${labels[s.surface]||"再生画面不明"}`,s.id);
    }
    return body+"</ul>"+(found.length>150?'<p class="quiet">最近の150回まで表示。検索で絞り込めます。</p>':"");
}
function settings(opts){
    return `<details class="manage"><summary>表示設定</summary>
    <form action="/" method="get">${hidden("video",opts.video)}${hidden("view",opts.view)}${hidden("q",opts.q)}${hidden("thumbnail",opts.thumbnail?"1":"")}
    <label for="range">集計期間</label><select id="range" name="range">${["30","90","365","all"].map(n=>`<option value="${n}"${n===opts.range?" selected":""}>${n==="all"?"全期間":"直近"+n+"日"}</option>`).join("")}</select><button>表示</button></form>
    <form action="/" method="get">${hidden("range",opts.range)}${hidden("video",opts.video)}${hidden("session",opts.session)}${hidden("view",opts.view)}${hidden("q",opts.q)}
    ${opts.thumbnail?'<a class="button" href="'+href(opts,{thumbnail:false})+'">サムネイルを隠す</a>':'<button name="thumbnail" value="1">YouTubeのサムネイルを表示</button>'}</form></details>`;
}
export function renderDashboard(options, result) {
    const {range,video,since,thumbnail,session,view,q}=options;
    const {sessions,partial,previous=new Map()}=result;
    const all=summarizeDashboard(sessions,!!video);
    const selected=video&&session ? sessions.find(x=>x.video===video&&x.id===session):null;
    const joined=selected&&options.join?joinedView(selected,sessions,previous):null;
    const showEvents=joined && joined.length>1 ? joined.flatMap((s,i)=>i?[["gap"],...s.events]:s.events) : selected?.events;
    const joinControl=selected ? (options.join ?
        `<p class="quiet">${joined.length>1?`${joined.length}件の近い記録を表示中。空白の長さや実際に同じ視聴だったかは不明です。`:"つなげられる近い記録はありません。"} <a href="${href(options,{join:false})}">この記録だけに戻す</a></p>` :
        `<p class="quiet"><a href="${href(options,{join:true})}">同じ動画の近い記録をつなぐ</a></p>`) : "";
    const showing=selected?summarizeDashboard([selected],true):all;
    const {totals,speeds,days,heat,unique,repeated}=showing;
    const dayRows=[...days].sort(([a],[b])=>b.localeCompare(a)).slice(0,31);
    const dayMax=Math.max(1,...dayRows.map(x=>x[1]));
    const header=`<header id="top"><div class="top">${video?`<a class="back button" href="${href(options,{video:"",session:""})}">‹ 全体に戻る</a>`:"<span></span>"}<h1>${video?"動画の視聴ログ":"視聴ログ"}</h1><form action="/logout" method="post"><button>ログアウト</button></form></div>
    ${video?"":`<form class="search" role="search" action="/" method="get">${hidden("range",range)}${hidden("view",view)}${hidden("thumbnail",thumbnail?"1":"")}<input type="search" name="q" maxlength="120" value="${e(q)}" aria-label="視聴ログを検索" placeholder="視聴ログを検索"><button>検索</button></form>
        <nav class="chips" aria-label="動画の表示方法">${views.map(([key,label])=>`<a href="${href(options,{view:key})}"${view===key?' aria-current="page"':''}>${label}</a>`).join("")}</nav>`}
    ${settings(options)}</header>`;
    const summaries=`<details class="activity" id="activity"><summary>詳しい統計</summary>
    <div class="grid">${card("実再生時間",duration(totals.wall))}${card("実再生したセッション",totals.watched)}${card("再生区間なし（0秒）",totals.opened)}</div>
    ${section("倍速別",table(["再生速度","実再生時間"],[...speeds].sort(([a],[b])=>a-b).map(([k,v])=>[fmt.format(k/1000)+"×",duration(v)])))}
    ${section("日別の実再生時間",table(["日付（日本時間）","実再生時間","比較"],dayRows.map(([day,ms])=>[day,duration(ms),`<meter aria-label="${day}" max="${dayMax}" value="${ms}"></meter>`])))}`;
    const overview=`<section id="videos" aria-label="視聴した動画">${appVideos(options,sessions,all)}</section>
    ${summaries}${section("次に見た動画（推定）",table(["A → B","回数","Aの対象数に占める割合"],
        all.edges.slice(0,30).map(x=>[videoLink(range,x.from,all.metadata)+" → "+videoLink(range,x.to,all.metadata),x.count,`${fmt.format(100*x.count/x.n)}%（${x.count}/${x.n}）`])),
        "開始時刻が30分以内で続いた実再生から推定。0秒・同時開始・明らかに重複するものは対象外。端末、自動再生、実際の終了時刻は不明です。")}</details>`;
    let detail="";
    if(video){
        const ordered=[...sessions].sort((a,b)=>b.started-a.started||String(b.id).localeCompare(String(a.id)));
        const latest=ordered[0];
        const active=selected||latest;
        const channel=channelLabel(all.metadata,video);
        const sessionForm=ordered.length?`<form class="actions" method="get" action="/">${hidden("range",range)}${hidden("video",video)}${hidden("thumbnail",thumbnail?"1":"")}${hidden("view",view)}${hidden("q",q)}
            <label for="session">視聴した回</label><select name="session" id="session">${ordered.map(x=>`<option value="${e(x.id)}"${active?.id===x.id?" selected":""}>${clock(x.started)} · ${duration(wallOf(x))} · ${surfaceLabel(x.surface)}</option>`).join("")}</select><button>表示</button></form>`:"";
        const seeks=selected?selected.events.filter(x=>x[0]==="seek"):[];
        detail=`<article class="detail-figure">${thumbnail?thumb(video,true):""}<h1 class="title">${e(videoLabel(all.metadata,video))}</h1><small>${channel?e(channel)+" · ":""}動画ID: ${e(video)}</small>
        <nav class="scope chips" aria-label="視聴の集計範囲"><a href="${href(options,{session:""})}"${selected?"":' aria-current="page"'}>累計</a>${active?`<a href="${href(options,{session:active.id})}"${selected?' aria-current="page"':""}>1回ごと</a>`:""}</nav>
        ${session&&!selected?'<p class="warning" role="status">指定した視聴回は、この期間にはありません。累計を表示しています。</p>':""}
        <p class="description"><strong>${selected?"この回の実再生":"実再生"} ${duration(totals.wall)}</strong> ${selected?`<span class="quiet">${clock(selected.started)} · ${surfaceLabel(selected.surface)}</span>`:`<span class="quiet"> · ${sessions.length}セッション</span>`}</p>
        ${sessionForm}${joinControl}${selected ? renderPlaybackTrajectory(showEvents) : renderTimeline(showing,true)}
        ${heat.length?section("繰り返し見た区間",table(["動画内の範囲","再生回数"],heat.slice(0,150).map(([a,b,n])=>[`${mediaTime(a)} → ${mediaTime(b)}`,n])),"巻き戻しや別の視聴回で見直した範囲。速度を切り替えただけの重なりは数えません。"):""}
        ${seeks.length?section("スキップ・巻き戻し",table(["移動前 → 移動後","種類"],seeks.slice(0,100).map(([,a,b])=>[`${mediaTime(a)} → ${mediaTime(b)}`,a>b?"巻き戻し":"スキップ"]))):""}
        ${summaries}<div class="grid">${card("重複なしの視聴範囲",duration(unique))}${card("2回以上見た範囲",duration(repeated))}</div></details></article>`;
    }
    return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>視聴ログ</title><style>${css}${timelineCss}${appStyles}</style></head><body><main>${header}
    ${partial?'<p class="warning" role="status">表示上限に達したため、読み込めた最新の履歴だけを集計しています。</p>':""}
    ${video?detail:overview}<footer>${range==="all"?"全期間":clock(since).slice(0,10)+" 以降（日本時間）"}。視聴ログは外部へ送信しません。サムネイルを表示する場合のみ、画像を取得するために動画IDをYouTubeに送ります。</footer></main></body></html>`;
}
