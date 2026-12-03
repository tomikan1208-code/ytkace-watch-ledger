const JST = 9 * 3600_000;
const DAY = 24 * 3600_000;
const MAX_ROWS = 1000;
const MAX_TEXT = 1_000_000;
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

export function summarizeDashboard(sessions, detail) {
    const videos = new Map(), speeds = new Map(), days = new Map(), metadata = new Map();
    const playback = [], events = new Map(), repeats = [];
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
        for (const [kind, a, b, rate, ms] of s.events) {
            if (kind === "watch") {
                wall += ms; span += b - a;
                put(speeds, rate, ms);
                if (detail) { put(events, a, 1); put(events, b, -1); }
            } else if (kind === "seek") ++jumps;
        }
        const key = wall ? "watched" : "opened";
        ++v[key]; ++totals[key]; totals.wall += wall; v.wall += wall; v.span += span;
        videos.set(s.video, v);
        if (wall) {
            put(days, clock(s.started).slice(0, 10), wall);
            playback.push({video:s.video, started:s.started, wall});
        }
        if (detail && repeats.length < 100) repeats.push({started:s.started, wall, span, jumps});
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
    const heat = [];
    for (const [point, delta] of [...events.entries()].sort((a,b) => a[0]-b[0])) {
        if (count > 0) {
            unique += point-prev;
            if (count >= 2) {
                repeated += point-prev;
                const last = heat.at(-1);
                if (last && last[1] === prev && last[2] === count) last[1] = point;
                else heat.push([prev,point,count]);
            }
        }
        prev = point; count += delta;
    }
    return {totals, videos, speeds, days, edges, repeats, heat, unique, repeated, metadata};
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
const section = (title, body, note = "") => `<section><h2>${e(title)}</h2>${note ? `<p class="quiet">${e(note)}</p>` : ""}${body}</section>`;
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
    const overview = section("視聴した動画", table(["動画 / チャンネル","実再生","実再生回数","0秒"],
        rows.map(([id,x])=>[videoLink(range,id,metadata,true),duration(x.wall),x.watched,x.opened])), "実再生時間の長い順に最大100件。動画を選ぶと区間と視聴日時を見られます。タイトルがない記録は動画IDで表示します。") +
        section("次に見た動画（推定）", table(["A → B","回数","Aの対象数に占める割合"],
        edges.slice(0,30).map(x=>[videoLink(range,x.from,metadata)+" → "+videoLink(range,x.to,metadata),x.count,`${fmt.format(100*x.count/x.n)}%（${x.count}/${x.n}）`])),
        "開始時刻が30分以内で続いた実再生から推定。0秒・同時開始・明らかに重複するものは対象外。端末、自動再生、実際の終了時刻は不明です。");
    const detail = thumbnailSection(range,video,thumbnail) +
        `<div class="grid">${card("動画内で進んだ尺",duration(v.span))}${card("重複なしの視聴範囲",duration(unique))}${card("2回以上見た範囲",duration(repeated))}</div>` +
        section("繰り返し見た区間", table(["動画内の範囲","再生回数"],
        heat.slice(0,150).map(([a,b,n])=>[`${duration(a)} → ${duration(b)}`,n])), "2回以上再生した範囲を位置順に最大150件。") +
        section("視聴セッション（日本時間）", table(["開始","実再生","動画内の尺","シーク推定"],
        repeats.map(x=>[clock(x.started),duration(x.wall),duration(x.span),x.jumps])), "直近100件まで。0秒は記録された再生区間がないセッション。");
    const speedsSorted = [...speeds].sort(([a],[b])=>a-b);
    return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>視聴ログ</title><style>${css}</style></head><body><main>
    <header><div class="tag">PRIVATE WATCH LEDGER</div><h1 class="video-heading">${video ? e(videoLabel(metadata,video)) : "視聴ログの統計"}</h1>
    ${video ? `<p class="quiet video-heading">${channelLabel(metadata,video) ? e(channelLabel(metadata,video))+" · " : ""}動画ID: ${safeVideo}</p>` : ""}
    <p class="quiet">${range === "all" ? "全期間" : clock(since).slice(0,10) + " 以降（日本時間）"} · ${sessions.length}セッション</p>
    <form action="/" method="get">${video ? `<input type="hidden" name="video" value="${safeVideo}">` : ""}<label for="range">集計期間</label><select id="range" name="range">${["30","90","365","all"].map(n=>`<option value="${n}"${n===range?" selected":""}>${n==="all"?"全期間":"直近"+n+"日"}</option>`).join("")}</select><button>表示</button>
    ${video ? `<a href="/?range=${safeRange}">全体に戻る</a>` : ""}</form><form action="/logout" method="post"><button>ログアウト</button></form></header>
    ${partial ? '<p class="warning" role="status">表示上限に達したため最新の一部だけを集計しています。期間を絞るか、PCでフルバックアップを集計してください。</p>' : ""}
    <div class="grid">${card("実再生時間",duration(totals.wall))}${card("実再生したセッション",totals.watched)}${card("再生区間なし（0秒）",totals.opened)}</div>
    ${video ? detail : overview}
    ${section("倍速別",table(["再生速度","実再生時間"],speedsSorted.map(([speed,ms])=>[fmt.format(speed/1000)+"×",duration(ms)])))}
    ${section("日別の実再生時間",table(["セッション開始日","実再生時間","比較"],dayRows.map(([day,ms])=>[day,duration(ms),`<meter aria-label="${day}" max="${dayMax}" value="${ms}"></meter>`])), "直近31記録日。日をまたいでもセッション開始日に割り当てます。")}
    <footer>動画の注視時間ではありません。再生位置の飛びや連続視聴は推定を含みます。視聴ログは外部サービスに送信しません。サムネイルは表示を選んだときだけYouTubeから読み込みます。</footer>
    </main></body></html>`;
}
