import assert from "node:assert/strict";
import test from "node:test";
import {dashboardOptions,renderDashboard} from "../cloudflare/dashboard.mjs";
const date=1796230800000;
const a={id:"11111111-1111-4111-8111-111111111111",video:"aaaaaaaaaaa",started:date,
 title:"番組 <test>",channel:"A & B",surface:"regular",events:[["open",0,0,0,0],["watch",0,8000,2000,4000]]};
const b={...a,id:"22222222-2222-4222-8222-222222222222",started:date+60_000,surface:"shorts",
 events:[["open",0,0,0,0],["watch",0,8000,1000,8000],["seek",8000,4000,0,0],["watch",4000,8000,1000,4000]]};
const c={...a,id:"33333333-3333-4333-8333-333333333333",video:"bbbbbbbbbbb",started:date+120_000,surface:undefined,title:"別番組",events:[["open",0,0,0,0]]};
const draw=(path="/?range=all")=>renderDashboard(dashboardOptions(new URL(path,"https://example.test")),{sessions:[a,b,c],partial:false});
test("native-style overview groups videos, searches and filters play surfaces",()=>{
 const html=draw();
 assert.match(html,/viewport-fit=cover/);
 assert.match(html,/safe-area-inset-bottom/);
 assert.match(html,/class="app-videos"/);
 assert.match(html,/動画ごとの履歴/);
 assert.ok(html.includes('/?range=all&amp;video=aaaaaaaaaaa'));
 assert.ok(html.includes('番組 &lt;test&gt;')&&html.includes('A &amp; B'));
 assert.doesNotMatch(html,/<script\b|<img /);
 const shorts=draw("/?range=all&view=shorts&q="+encodeURIComponent("A & B"));
 assert.ok(shorts.includes('name="q" maxlength="120" value="A &amp; B"'));
 assert.ok(shorts.includes(b.id)); assert.ok(!shorts.includes(a.id));
 assert.doesNotMatch(shorts,/開いただけ/);
 const no=draw("/?range=all&q=nothing");
 assert.match(no,/一致する履歴がありません/);
 assert.ok(draw("/?range=all&thumbnail=1").includes('loading="lazy"'));
});
test("video detail preserves settings; cumulative and exact session use separate data",()=>{
 const hidden=draw("/?range=all&video="+a.video);
 assert.match(hidden,/全体に戻る/);
 assert.match(hidden,/YouTubeのサムネイルを表示/);
 assert.match(hidden,/action="\/logout" method="post"/);
 assert.match(hidden,/実再生 16秒/);
 assert.match(hidden,/aria-current="page">累計/);
 assert.match(hidden,/>2回<.*>3回<.*>4回以上</s);
 assert.doesNotMatch(hidden,/<img /);
 const exact=draw("/?range=all&video="+a.video+"&session="+b.id+"&thumbnail=1");
 assert.match(exact,/name="thumbnail" value="1"/);
 assert.match(exact,/src="\/api\/v1\/thumbnail\?video=aaaaaaaaaaa"/);
 assert.match(exact,/この回の実再生 12秒/);
 assert.match(exact,/aria-current="page">1回ごと/);
 assert.match(exact,/スキップ・巻き戻し/);
 assert.doesNotMatch(exact,/class="timeline-label">2×/);
 assert.match(draw("/?range=all&video="+a.video+"&session="+c.id),/指定した視聴回は、この期間にはありません/);
});
test("untrusted inputs are bounded and cannot select a session without a video",()=>{
 const options=p=>dashboardOptions(new URL(p,"https://example.test"));
 assert.equal(options("/?session="+a.id),null);
 assert.equal(options("/?video="+a.video+"&session=<img>"),null);
 assert.equal(options("/?view=unrecognized"),null);
 assert.equal(options("/?q="+("x".repeat(121))),null);
});
