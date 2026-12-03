import assert from "node:assert/strict";
import test from "node:test";
import {dashboardOptions, renderDashboard} from "../cloudflare/dashboard.mjs";
const s={id:"11111111-1111-4111-8111-111111111111",video:"aaaaaaaaaaa",started:1796230800000,
 title:"番組 <test>", channel:"A & B",events:[["open",0,0,0,0],["watch",0,8000,2000,4000]]};
const draw=(path="/?range=all")=>renderDashboard(dashboardOptions(new URL(path,"https://example.test")),
 {sessions:[s],partial:false});
test("mobile overview has compact video cards and functional section navigation",()=>{
 const html=draw();
 for(const id of ["top","videos","activity"]) {
   assert.ok(html.includes('href="#'+id+'"'));
   assert.ok(html.includes('id="'+id+'"'));
 }
 assert.match(html,/viewport-fit=cover/);
 assert.match(html,/safe-area-inset-bottom/);
 assert.match(html,/class="app-videos"/);
 assert.ok(html.includes('/?range=all&amp;video=aaaaaaaaaaa'));
 assert.ok(html.includes('番組 &lt;test&gt;')&&html.includes('A &amp; B'));
 assert.doesNotMatch(html,/<script\b/);
});
test("video detail retains period, thumbnail opt-in and logout",()=>{
 const hidden=draw("/?range=all&video=aaaaaaaaaaa");
 assert.match(hidden,/全体に戻る/);
 assert.match(hidden,/YouTubeのサムネイルを表示/);
 assert.match(hidden,/action="\/logout" method="post"/);
 assert.doesNotMatch(hidden,/<img /);
 const shown=draw("/?range=all&video=aaaaaaaaaaa&thumbnail=1");
 assert.match(shown,/name="thumbnail" value="1"/);
 assert.match(shown,/src="\/api\/v1\/thumbnail\?video=aaaaaaaaaaa"/);
});
