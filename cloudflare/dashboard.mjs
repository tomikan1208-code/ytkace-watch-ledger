const JST = 9 * 3600_000;
const DAY = 24 * 3600_000;
const MAX_ROWS = 1000;
const MAX_TEXT = 1_000_000;
const surfaceLabel = (surface) => surface === "shorts" ? "ショート画面" : surface === "regular" ? "通常プレイヤー" : "不明";
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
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

export async function readForDashboard(db, {since, video}) {
    const primary = typeof db.withSession === "function" ? db.withSession("first-primary") : db;
    const sql = `SELECT id,started,body FROM sessions WHERE started>=? ${video ? "AND video=? " : ""}
        AND (started,id)<(?,?) ORDER BY started DESC,id DESC LIMIT 40`;
    const sessions = [];
    let before = 4102444800001, cursor = "", chars = 0;
    for (;;) {
        const args = video ? [since, video, before, cursor] : [since, before, cursor];
        const {results} = await primary.prepare(sql).bind(...args).all();
        if (results.length === 0) break;
        for (const row of results) {
            chars += row.body.length;
            if (sessions.length >= MAX_ROWS || chars > MAX_TEXT)
                return {sessions, partial: true};
            sessions.push(JSON.parse(row.body));
        }
        if (results.length < 40) break;
        ({started: before, id: cursor} = results.at(-1));
    }
    return {sessions, partial: false};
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
    const heat = [], viewed = [];
    for (const [point, delta] of [...events.entries()].sort((a,b) => a[0]-b[0])) {
        if (count > 0) {
            unique += point-prev;
            const lastView = viewed.at(-1);
            if (lastView && lastView[1] === prev) lastView[1] = point;
            else viewed.push([prev,point]);
            if (count >= 2) {
                repeated += point-prev;
                const last = heat.at(-1);
                if (last && last[1] === prev && last[2] === count) last[1] = point;
                else heat.push([prev,point,count]);
            }
        }
        prev = point; count += delta;
    }
    for (const [rate,spans] of speedSpans) speedSpans.set(rate, mergedSpans(spans));
    return {totals, videos, speeds, days, edges, repeats, heat, unique, repeated, metadata, viewed, speedSpans};
}

export function dashboardOptions(url, now = Date.now()) {
    const range = url.searchParams.get("range") ?? "30";
    const video = url.searchParams.get("video") ?? "";
    const thumb = url.searchParams.get("thumbnail");
    if (!["30","90","365","all"].includes(range) ||
        (video && (video.length !== 11 || !VIDEO_ID.test(video))) ||
        (thumb !== null && (thumb !== "1" || !video))) return null;
    const since = range === "all" ? 0 : Math.floor((now + JST) / DAY) * DAY - JST - (Number(range)-1)*DAY;
    return {range, video, since, thumbnail: thumb === "1"};
}
const esc = e;
const empty = '<p class="quiet">この期間の記録はありません。</p>';
const css = `
:root{color-scheme:dark;background:#0e121b;color:#eff4fd;font:16px system-ui,sans-serif;--ink:#95a6bc;--accent:#7ce7c3}
*{box-sizing:border-box}body{margin:0}main{max-width:69rem;margin:auto;padding:clamp(1rem,4vw,2.7rem)}
header{border-bottom:1px solid #344154;margin-bottom:1.5rem;padding-bottom:1.2rem}
h1{font-size:clamp(1.65rem,5vw,2.65rem);margin:.35rem 0}h2{font-size:1.27rem;margin:.15rem 0 .8rem}
p{line-height:1.65}.tag{color:var(--accent);font-size:.82rem;font-weight:700;letter-spacing:.12em}
.quiet,th{color:var(--ink)}a{color:#9ee8f8;text-underline-offset:.22em;overflow-wrap:anywhere}
.video-channel{display:block;color:var(--ink);font-size:.82rem;margin-top:.2rem;overflow-wrap:anywhere}
.thumb{display:block;width:min(100%,30rem);height:auto;border-radius:.6rem}
.video-heading{overflow-wrap:anywhere}
form{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap;margin-top:1rem}
button,select{font:inherit;color:inherit;background:#26354a;padding:.42rem .65rem;border:1px solid #60748e;border-radius:.4rem}
button{cursor:pointer}button:hover{background:#39516a}:focus-visible{outline:2px solid #7ce7c3;outline-offset:2px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(10.5rem,1fr));gap:.7rem;margin-bottom:1rem}
.card,section{background:#161e2b;border:1px solid #2d394a;border-radius:.85rem;padding:1rem}
section{margin:.8rem 0}.card span{display:block;color:var(--ink);margin-bottom:.4rem}.card strong{font-size:1.42rem}
.warning{border:1px solid #ba9851;background:#302913;padding:.75rem;border-radius:.5rem}
.scroll{overflow:auto}table{width:100%;border-collapse:collapse;text-align:left;font-variant-numeric:tabular-nums}
td,th{padding:.58rem .5rem;border-bottom:1px solid #2d394a}td:not(:first-child),th:not(:first-child){text-align:right}
meter{width:100%;min-width:2rem;height:1rem;accent-color:var(--accent)}
footer{color:var(--ink);font-size:.9rem;margin-top:1.5rem}`;
const timelineCss = `
.timeline{margin:0}.timeline-list{display:grid;gap:.55rem;margin:.95rem 0}
.timeline-row,.timeline-axis{display:grid;grid-template-columns:4.1rem minmax(0,1fr);gap:.6rem;align-items:center}
.timeline-label{font-size:.85rem;font-weight:650;line-height:1.15}
.timeline-row svg{width:100%;height:1.15rem;display:block;background:#273447;border:1px solid #566780;border-radius:.25rem}
.timeline-axis-scale{display:flex;justify-content:space-between;color:var(--ink);font-size:.75rem;font-variant-numeric:tabular-nums}
.timeline-axis-title{text-align:right;font-size:.78rem;color:var(--ink);margin:.35rem 0 .9rem}
.timeline details{border-top:1px solid #344154;padding-top:.85rem}
.timeline summary{cursor:pointer;font-weight:650}.timeline .quiet{font-size:.88rem}
.timeline .scroll{margin-top:.5rem}`;
const section = (title, body, note = "", id = "") => `<section${id ? ` id="${id}"` : ""}><h2>${e(title)}</h2>${note ? `<p class="quiet">${e(note)}</p>` : ""}${body}</section>`;
const table = (labels, rows) => rows.length ?
    `<div class="scroll"><table><thead><tr>${labels.map(x => `<th scope="col">${e(x)}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join("")}</tr>`).join("")}</tbody></table></div>` : empty;
const card = (label,value) => `<div class="card"><span>${e(label)}</span><strong>${e(value)}</strong></div>`;
const videoLabel = (metadata,v) => metadata.get(v)?.title?.text || v;
const channelLabel = (metadata,v) => metadata.get(v)?.channel?.text || "";
const videoLink = (range, v, metadata, channel = false) =>
    `<a href="/?range=${esc(range)}&amp;video=${esc(encodeURIComponent(v))}">${e(videoLabel(metadata,v))}</a>` +
    (channel && channelLabel(metadata,v) ? `<small class="video-channel">${e(channelLabel(metadata,v))}</small>` : "");
function thumbnailSection(range, video, visible) {
    if (video.length !== 11 || !VIDEO_ID.test(video)) return "";
    if (visible) {
        const url = `/api/v1/thumbnail?video=${video}`;
        return section("サムネイル", `<img class="thumb" src="${url}" alt="YouTubeサムネイル" referrerpolicy="no-referrer" width="480" height="360">
        <p><a href="/?range=${esc(range)}&amp;video=${esc(video)}">サムネイルを隠す</a></p>`);
    }
    return section("サムネイル", `<form action="/" method="get">
        <input type="hidden" name="range" value="${esc(range)}">
        <input type="hidden" name="video" value="${esc(video)}">
        <button name="thumbnail" value="1">YouTubeのサムネイルを表示</button></form>`,
        "表示ボタンを押した場合のみ、サーバーが動画IDをYouTubeに送って画像を取得します。");
}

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
function renderTimeline({viewed,heat,speedSpans,speeds}) {
    const end = viewed.at(-1)?.[1];
    if (!end) return section("動画内の再生タイムライン",empty,"","timeline");
    const rates = [...speedSpans.keys()];
    const shownRates = rates.length > 10
        ? [...new Set([...(rates.includes(2000) ? [2000] : []),
            ...rates.sort((a,b) => speeds.get(b)-speeds.get(a)).slice(0,9)])].sort((a,b) => a-b)
        : rates.sort((a,b) => a-b);
    const repeatedSpans = mergedSpans(heat.map(([a,b]) => [a,b]));
    const lanes = [["再生あり",viewed,"#65b7fc"],["2回以上",repeatedSpans,"#ffc97d"],
        ...shownRates.map(rate => [rateName(rate),speedSpans.get(rate),rate === 2000 ? "#d5a9ff" : "#7ce7c3"])];
    const approximate = lanes.some(([,spans]) => spans.length > 180);
    const exactRates = shownRates.slice().sort((a,b) => Number(b===2000)-Number(a===2000) || a-b);
    const details = exactRates.map(rate => {
        const spans = speedSpans.get(rate);
        return `<h3>${e(rateName(rate))}</h3>` + table(["開始","終了"],spans.slice(0,150).map(([a,b]) => [mediaTime(a),mediaTime(b)])) +
            (spans.length > 150 ? `<p class="quiet">最初の150区間のみ表示（全${spans.length}区間）。</p>` : "");
    }).join("");
    return section("動画内の再生タイムライン",
        `<figure class="timeline"><figcaption class="quiet">横軸は動画内の位置。右端は記録上もっとも先まで再生した位置で、動画の終了とは限りません。同じ位置を異なる速度で見た場合は、両方の行に色が付きます。</figcaption>
        <div class="timeline-list">${lanes.map(([label,spans,colour]) => timelineRow(label,spans,end,colour)).join("")}</div>
        <div class="timeline-axis" aria-hidden="true"><span></span><div class="timeline-axis-scale"><span>0:00</span><span>${mediaTime(Math.round(end/2))}</span><span>${mediaTime(end)}</span></div></div>
        <p class="timeline-axis-title">動画内の位置（分:秒）</p>
        ${approximate ? '<p class="quiet">細かい区間が多い行は、色をまとめて表示しています。</p>' : ""}
        ${shownRates.length < rates.length ? '<p class="quiet">速度は再生時間が長いものを中心に表示しています。</p>' : ""}
        <details><summary>速度別の正確な区間を見る</summary>${details}</details></figure>`,"","timeline");
}

const appStyles = `
:root{color-scheme:dark;--ink:#acb9cb;--accent:#8cf1d0}
html{scroll-padding-top:1rem;scroll-padding-bottom:7rem}
body{background:radial-gradient(ellipse at 45% 0,#1b293a,transparent 36rem),#0d121b;min-height:100vh}
main{max-width:62rem}
.app-header{position:relative;border:0;padding:0;margin:0 0 1rem}
.app-brand{display:flex;align-items:center;justify-content:space-between;gap:1rem;color:var(--ink);font-size:.82rem;letter-spacing:.14em;font-weight:750}
.app-brand form{margin:0}.app-brand button{background:transparent;border:1px solid #39495d;border-radius:999px;font-size:.76rem;padding:.35rem .65rem;letter-spacing:0}
.brand-mark{display:inline-grid;place-items:center;width:1.64rem;height:1.64rem;background:#19483f;border-radius:.5rem;color:#a0f8df;margin-right:.35rem}
.app-header h1{margin:.85rem 0 .25rem}.app-header p{margin:.35rem 0}.app-header .filter{margin-top:.9rem}
.app-header .filter select,.app-header .filter button{font-size:.875rem}.app-header .filter label{color:var(--ink);font-size:.8rem}
.app-hero{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr) minmax(0,1fr);gap:.65rem;margin:1rem 0}
.app-hero .card{padding:.8rem;min-width:0}.app-hero .card:first-child{background:linear-gradient(145deg,#193f3a,#17302f);border-color:#35665b}
.app-hero .card span{font-size:.8rem;line-height:1.4}.app-hero .card strong{font-size:clamp(1rem,4.8vw,1.6rem);overflow-wrap:anywhere}
.card,section{box-shadow:0 .35rem 1rem #060a1030}
.app-videos{display:grid;gap:.45rem;margin:0;padding:0;list-style:none}.app-videos a{display:grid;grid-template-columns:2.25rem minmax(0,1fr) auto 1rem;align-items:center;gap:.65rem;min-height:3.6rem;background:#101a27;border:1px solid #26364a;border-radius:.7rem;padding:.45rem .55rem;text-decoration:none;color:#eef5ff}
.app-videos a:hover,.app-videos a:focus-visible{background:#21334b}.app-videos .icon{display:grid;place-items:center;width:2.25rem;height:2.25rem;border-radius:.55rem;color:#9af2d6;background:#1c413b}
.app-videos .name{font-size:.94rem;font-weight:650;overflow-wrap:anywhere}.app-videos .time{font-weight:700;text-align:right;font-size:.9rem;color:#e0faed}.app-videos small{display:block;color:var(--ink);font-size:.75rem;font-weight:400;margin-top:.14rem;text-align:inherit}.app-videos b:last-child{color:var(--ink)}
.app-nav{display:flex;gap:.35rem;padding:.45rem;background:#111b29;border:1px solid #35445a;border-radius:.8rem;margin:0 0 .8rem}
.app-nav a{flex:1;min-width:0;display:flex;justify-content:center;align-items:center;gap:.35rem;color:#d8e5f6;text-decoration:none;padding:.55rem .1rem;font-size:.87rem;border-radius:.55rem;text-align:center}
.app-nav a:is(:hover,:focus-visible){background:#255046;color:#b5ffe5}.app-nav a span{font-size:1.05rem;line-height:1;color:var(--accent)}
.app-back{display:inline-block;margin-top:.75rem;font-size:.86rem}.app-note{margin:.5rem 0 0}
@media(max-width:580px){
 main{padding-bottom:calc(5.5rem + env(safe-area-inset-bottom,0px))}
 .app-nav{position:fixed;left:0;right:0;bottom:0;z-index:4;margin:0;border-width:1px 0 0;border-radius:0;padding:.35rem max(.55rem,env(safe-area-inset-right,0px)) calc(.35rem + env(safe-area-inset-bottom,0px)) max(.55rem,env(safe-area-inset-left,0px));background:#111a27}
 .app-nav a{flex-direction:column;min-height:2.75rem;padding:.35rem .1rem;font-size:.72rem;line-height:1.2}
 .app-hero .card{padding:.62rem .52rem}.app-hero .card span{font-size:.72rem}
 .app-videos a{gap:.46rem;padding:.4rem .48rem;grid-template-columns:1.9rem minmax(0,1fr) auto .66rem}.app-videos .icon{width:1.9rem;height:1.9rem}
}
`;
function appNav(video, range) {
 const tabs = video ? [[`/?range=${esc(range)}`, "⌂", "概要"], ["#timeline","▤","再生区間"], ["#activity","◷","再生データ"]] :
   [["#top","⌂","概要"],["#videos","▶","動画"],["#activity","▤","再生データ"]];
 return `<nav class="app-nav" aria-label="視聴ログのナビゲーション">${tabs.map(([href,icon,label])=>`<a href="${href}"><span aria-hidden="true">${icon}</span>${label}</a>`).join("")}</nav>`;
}
function appVideos(rows, range, metadata) {
 if(!rows.length) return empty;
 return `<ul class="app-videos">${rows.map(([id,stats])=>{
   const channel=channelLabel(metadata,id);
   return `<li><a href="/?range=${esc(range)}&amp;video=${esc(encodeURIComponent(id))}"><span class="icon" aria-hidden="true">▶</span><span class="name">${e(videoLabel(metadata,id))}${channel?`<small>${e(channel)}</small>`:""}</span><span class="time">${e(duration(stats.wall))}<small>再生 ${stats.watched}回${stats.opened?` · 0秒 ${stats.opened}回`:""}</small></span><b aria-hidden="true">›</b></a></li>`;
 }).join("")}</ul>`;
}
export function renderDashboard(options, result) {
    const {range, video, since, thumbnail} = options;
    const {sessions, partial} = result;
    const stats = summarizeDashboard(sessions, !!video);
    const {totals, videos, speeds, days, edges, heat, unique, repeated, repeats, metadata} = stats;
    const dayRows = [...days].sort(([a],[b]) => b.localeCompare(a)).slice(0,31);
    const dayMax = Math.max(1,...dayRows.map(x=>x[1]));
    const rows = [...videos].sort((a,b)=>b[1].wall-a[1].wall).slice(0,100);
    const v = videos.get(video) || {span:0};
    const safeRange = esc(range), safeVideo = esc(video);
    const overview = section("視聴した動画", appVideos(rows,range,metadata),
        "実再生時間の長い順に最大100件。動画を選ぶと区間と視聴日時を見られます。","videos") +
        section("次に見た動画（推定）", table(["A → B","回数","Aの対象数に占める割合"],
        edges.slice(0,30).map(x=>[videoLink(range,x.from,metadata)+" → "+videoLink(range,x.to,metadata),x.count,`${fmt.format(100*x.count/x.n)}%（${x.count}/${x.n}）`])),
        "開始時刻が30分以内で続いた実再生から推定。0秒・同時開始・明らかに重複するものは対象外。端末、自動再生、実際の終了時刻は不明です。");
    const detail = renderTimeline(stats) + thumbnailSection(range,video,thumbnail) +
        `<div class="grid">${card("動画内で進んだ尺",duration(v.span))}${card("重複なしの視聴範囲",duration(unique))}${card("2回以上見た範囲",duration(repeated))}</div>` +
        section("繰り返し見た区間", table(["動画内の範囲","再生回数"],
        heat.slice(0,150).map(([a,b,n])=>[`${mediaTime(a)} → ${mediaTime(b)}`,n])), "別の視聴セッションまたは巻き戻し後に再び再生した範囲を表示。速度変更や小さな記録の重なりだけでは再視聴に数えません。位置順に最大150件。") +
        section("視聴セッション（日本時間）", table(["開始","再生画面","実再生","動画内の尺","シーク推定"],
        repeats.map(x=>[clock(x.started),surfaceLabel(x.surface),duration(x.wall),duration(x.span),x.jumps])), "直近100件まで。「不明」は旧ログまたは再生画面を確認できなかった記録。0秒は記録された再生区間がないセッション。");
    const speedsSorted = [...speeds].sort(([a],[b])=>a-b);
    return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#101822"><title>視聴ログ</title><style>${css}${timelineCss}
${appStyles}</style></head><body><main id="top">
    <header class="app-header"><div class="app-brand"><div><span class="brand-mark" aria-hidden="true">▶</span> WATCH LEDGER</div><form action="/logout" method="post"><button>ログアウト</button></form></div>
    ${video ? `<a class="app-back" href="/?range=${safeRange}">‹ 全体に戻る</a>` : ""}
    <h1 class="video-heading">${video ? e(videoLabel(metadata,video)) : "視聴ログの統計"}</h1>
    ${video ? `<p class="quiet video-heading">${channelLabel(metadata,video) ? e(channelLabel(metadata,video))+" · " : ""}動画ID: ${safeVideo}</p>` : ""}
    <p class="quiet">${range === "all" ? "全期間" : clock(since).slice(0,10) + " 以降（日本時間）"} · ${sessions.length}セッション</p>
    <form class="filter" action="/" method="get">${video ? `<input type="hidden" name="video" value="${safeVideo}">` : ""}${thumbnail ? `<input type="hidden" name="thumbnail" value="1">`:""}<label for="range">集計期間</label><select id="range" name="range">${["30","90","365","all"].map(n=>`<option value="${n}"${n===range?" selected":""}>${n==="all"?"全期間":"直近"+n+"日"}</option>`).join("")}</select><button>表示</button>
    </form></header>
    ${appNav(video, range)}
    ${partial ? '<p class="warning" role="status">表示上限に達したため最新の一部だけを集計しています。期間を絞るか、PCでフルバックアップを集計してください。</p>' : ""}
    <div class="app-hero">${card("実再生時間",duration(totals.wall))}${card("実再生したセッション",totals.watched)}${card("再生区間なし（0秒）",totals.opened)}</div>
    ${video ? detail : overview}
    ${section("倍速別",table(["再生速度","実再生時間"],speedsSorted.map(([speed,ms])=>[fmt.format(speed/1000)+"×",duration(ms)])),"","activity")}
    ${section("日別の実再生時間",table(["セッション開始日","実再生時間","比較"],dayRows.map(([day,ms])=>[day,duration(ms),`<meter aria-label="${day}" max="${dayMax}" value="${ms}"></meter>`])), "直近31記録日。日をまたいでもセッション開始日に割り当てます。")}
    <footer>動画の注視時間ではありません。再生位置の飛びや連続視聴は推定を含みます。視聴ログは外部サービスに送信しません。サムネイルは表示を選んだときだけYouTubeから読み込みます。</footer>
    </main></body></html>`;
}
