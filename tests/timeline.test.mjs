import test from 'node:test';
import assert from 'node:assert/strict';
import { dashboardOptions, renderDashboard, summarizeDashboard } from '../cloudflare/dashboard.mjs';

const video='aaaaaaaaaaa';
const watch=(start,end,speed,wall=1000)=>['watch',start,end,speed,wall];
const seek=(start,end)=>['seek',start,end,0,0];
const s=(events,started=1796230800000)=>({id:String(started),video,started,events});

test('sample jitter and speed changes stay in the same pass; actual rewind counts',()=>{
  const initial=s([watch(0,5000,1000),watch(4900,10000,2000),watch(10000,12000,1000)]);
  const one=summarizeDashboard([initial],true);
  assert.deepEqual(one.heat,[]);
  assert.equal(one.repeated,0);
  assert.deepEqual(one.viewed,[[0,12000]]);
  assert.deepEqual(one.speedSpans.get(2000),[[4900,10000]]);
  assert.equal(one.totals.wall,3000);
  const twice=s([...initial.events,seek(12000,3500),watch(3500,8000,2000)]);
  const two=summarizeDashboard([twice],true);
  assert.deepEqual(two.heat,[[3500,8000,2]]);
  assert.deepEqual(two.speedSpans.get(2000),[[3500,10000]]);
  assert.equal(two.unique,12000);
  assert.equal(two.repeated,4500);
});

test('separate sessions count; seeks and unrecorded gaps are not shaded',()=>{
  const result=summarizeDashboard([
    s([watch(10,1200,1000),seek(1200,4000),watch(4000,5000,1000)]),
    s([watch(4500,8000,2000)],1796230802000)
  ],true);
  assert.deepEqual(result.viewed,[[10,1200],[4000,8000]]);
  assert.deepEqual(result.heat,[[4500,5000,2]]);
  assert.equal(result.unique,5190);
});

test('detail renders media axis, exact speed and repeat intervals, thumbnail remains opt-in',()=>{
  const options=dashboardOptions(new URL('https://example.test/?range=all&video='+video));
  const data={sessions:[
    s([watch(65000,67402,2000),seek(67402,66500),watch(66500,68230,1000)])
  ],partial:false};
  const html=renderDashboard(options,data);
  assert.match(html,/動画内の再生タイムライン/);
  assert.match(html,/right|timeline-axis-scale/);
  assert.match(html,/<span class="timeline-label">2×<\/span>/);
  assert.match(html,/<svg aria-hidden="true"/);
  assert.match(html,/1:05<\/td><td>1:07\.402/);
  assert.match(html,/1:06\.5 → 1:07\.402/);
  assert.match(html,/1:08\.23/);
  assert.match(html,/YouTubeのサムネイルを表示/);
  assert.doesNotMatch(html,/<img /);
  assert.doesNotMatch(html,/<script/);
  assert.match(renderDashboard(options,{sessions:[s([seek(0,9000)])],partial:false}),/この期間の記録はありません/);
});

test('large sparse timelines limit plotted segments but distinguish approximation',()=>{
  const opts=dashboardOptions(new URL('https://example.test/?range=all&video='+video));
  const events=Array.from({length:220},(_,i)=>watch(i*1000,i*1000+500,2000,250));
  const html=renderDashboard(opts,{sessions:[s(events)],partial:false});
  assert.match(html,/細かい区間が多い行は/);
  assert.match(html,/（全220区間）/);
  for (const match of html.matchAll(/<path fill="[^"]+" d="([^"]*)"/g))
    assert.ok(match[1].split('M').length-1 <= 180);
});
