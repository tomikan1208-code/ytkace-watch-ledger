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
 assert.match(hidden,/>2回<.*>3回</s);
 assert.doesNotMatch(hidden,/4回以上|data-count="0"/);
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

test("each cumulative video scales exact source intervals from zero to its own maximum",()=>{
 const make=(video,n)=>Array.from({length:n},(_,i)=>({...a,video,id:`${video}-${i}`,started:date+i*60_000,
  events:[["open",0,0,0,0],["watch",1000+i*1000,1000+n*1000,1000,(n-i)*1000]]}));
 const sessions=[...make(a.video,7),...make("ccccccccccc",4)];
 const html=video=>renderDashboard(dashboardOptions(new URL("/?range=all&video="+video,"https://example.test")),{sessions:sessions.filter(s=>s.video===video),partial:false});
 const get=(page,n)=>page.match(new RegExp('data-count="'+n+'" fill="([^"]+)" d="([^"]+)"'));
 const seven=html(a.video), four=html("ccccccccccc");
 assert.match(seven,/最多7回/); assert.match(four,/最多4回/);
 for(let i=0;i<=7;i++) assert.ok(get(seven,i),`missing ${i}`);
 assert.equal(new Set(Array.from({length:8},(_,i)=>get(seven,i)[1])).size,8);
 assert.equal(get(seven,0)[1],"#d7dbe2");
 assert.equal(get(seven,1)[1],get(four,1)[1]);
 assert.notEqual(get(seven,7)[1],get(four,4)[1]);
 assert.notEqual(get(seven,4)[1],get(four,4)[1]);
 assert.equal(get(seven,4)[2],"M500.00000 0H625.00000V12H500.00000Z");
 assert.equal(get(seven,5)[2],"M625.00000 0H750.00000V12H625.00000Z");
 const hues=Array.from({length:7},(_,i)=>Number(get(seven,i+1)[1].match(/^hsl\(([\d.]+),76%,50%\)$/)[1]));
 for(let i=0;i<hues.length;i++) assert.ok(Math.abs((hues[i]-hues[(i+1)%7]+360)%360-360/7)<0.0002);
 assert.doesNotMatch(seven,/4回以上/);
});

test("one viewing session renders a real-playback trajectory, with pause duration not invented",()=>{
 const session={...a,events:[["open",0,0,0,0],["watch",0,20000,1000,20000],
  ["watch",20000,60000,2000,20000],["seek",60000,35000,0,0],["watch",35000,50000,1000,15000],
  ["seek",50000,90000,0,0],["pause",90000,90000,0,0],["watch",90000,120000,2000,15000]]};
 const render=query=>renderDashboard(dashboardOptions(new URL("/?range=all&video="+a.video+query,"https://example.test")),{sessions:[session],partial:false});
 const plot=render("&session="+a.id);
 assert.match(plot,/id="trajectory"/);
 assert.match(plot,/再生した時間（停止時間を除く）/);
 assert.match(plot,/巻き戻し -25秒/);
 assert.match(plot,/スキップ \+40秒/);
 assert.match(plot,/<circle[^>]+><title>一時停止（長さ不明）/);
 assert.match(plot,/<title>2×/);
 assert.doesNotMatch(plot,/id="timeline"/);
 assert.match(render(""),/id="timeline"/);
 assert.doesNotMatch(render(""),/id="trajectory"/);
});

test("recorded long pauses use an equally short wavy break without changing watch totals",()=>{
 const draw=duration=>{
  const sessions=[{...a,events:[["open",0,0,0,0],["watch",0,15000,1000,15000],
   ["pause",15000,15000,0,duration],["watch",15000,30000,1000,15000]]}];
  return renderDashboard(dashboardOptions(new URL("/?range=all&video="+a.video+"&session="+a.id,"https://example.test")),{sessions,partial:false});
 };
 const path=(html)=>html.match(/data-pause-ms="\d+" d="([^"]+)"/)[1];
 assert.match(draw(192340),/この回の実再生 30秒/);
 assert.match(draw(192340),/停止 3:12（省略）/);
 assert.match(draw(10000),/省略波線/);
 assert.equal(path(draw(10000)),path(draw(192340)));
 assert.doesNotMatch(path(draw(9999)),/q/);
 assert.match(draw(0),/一時停止（長さ不明）/);
});

test("join is opt-in and never crosses another video's intervening record",()=>{
 const first={...a,events:[["open",0,0,0,0],["watch",0,6000,1000,6000]]};
 const second={...b,started:first.started+90000,surface:first.surface,events:[["open",6000,6000,0,0],["watch",6000,10000,1000,4000]]};
 const opts=join=>dashboardOptions(new URL("/?range=all&video="+a.video+"&session="+first.id+(join?"&join=1":""),"https://example.test"));
 const render=(join,prev,rows=[first,second])=>renderDashboard(opts(join),{sessions:rows,partial:false,previous:new Map([[second.id,prev]])});
 assert.match(render(false,first.id),/同じ動画の近い記録をつなぐ/);
 assert.doesNotMatch(render(false,first.id),/data-gap/);
 assert.match(render(true,first.id),/2件の近い記録を表示中/);
 assert.match(render(true,first.id),/data-gap="1"/);
 assert.doesNotMatch(render(true,c.id),/data-gap/);
 assert.doesNotMatch(render(true,first.id,[first,{...second,started:first.started+360000}]),/data-gap/);
});
test("unexplained media position gap is not shown as either a pause or a seek",()=>{
 const session={...a,events:[["open",0,0,0,0],["watch",0,5000,1000,5000],["unknown",5000,5000,0,0],["play",30000,30000,0,0],["watch",30000,35000,1000,5000]]};
 const html=renderDashboard(dashboardOptions(new URL("/?range=all&video="+a.video+"&session="+a.id,"https://example.test")),{sessions:[session],partial:false});
 assert.match(html,/data-gap="1"/);
 assert.match(html,/この回の実再生 10秒/);
 assert.doesNotMatch(html,/data-pause-ms|一時停止（長さ不明）|スキップ・巻き戻し/);
});

test("pause segment stays visible on a long video",()=>{
 const sessions=[{...a,events:[["open",0,0,0,0],["watch",0,3600000,1000,3600000],
  ["pause",3600000,3600000,0,30000],["watch",3600000,3660000,1000,60000]]}];
 const html=renderDashboard(dashboardOptions(new URL("/?range=all&video="+a.video+"&session="+a.id,"https://example.test")),{sessions,partial:false});
 const m=html.match(/data-pause-ms="30000" d="M([\d.]+) [\d.]+H[\d.]+q[^"]*H([\d.]+)"/);
 assert.ok(m, html.slice(html.indexOf("data-pause-ms")-50,html.indexOf("data-pause-ms")+200));
 assert.ok(Number(m[2])-Number(m[1])>=10);
 assert.match(html,/停止 0:30（省略）/);
});
