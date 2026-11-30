// 📡 Trading signals: https://194-242-56-10.sslip.io/m/gh
// The dashboard page: plain HTML, CSS and JS in one string (no framework, no CDN). It polls /api/summary and renders.
export const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Run Dashboard</title>
<style>
:root{--bg:#fbfbfa;--fg:#1d1d1b;--mut:#6b6b66;--line:#e3e2de;--card:#fff;--good:#1f7a3f;--bad:#b3261e;--warn:#9a6700;--acc:#2f5fb3}
@media (prefers-color-scheme:dark){:root{--bg:#161615;--fg:#e8e7e3;--mut:#9a9a94;--line:#2d2d2a;--card:#1e1e1c;--good:#5cc184;--bad:#f2867d;--warn:#e0b44c;--acc:#7fa6f0}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.45 ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:10px 16px;display:flex;gap:16px;align-items:baseline;flex-wrap:wrap;z-index:2}
h1{font-size:15px;margin:0}h2{font-size:13px;margin:0 0 8px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut)}
main{padding:12px 16px;display:grid;gap:12px;max-width:1500px}
section{background:var(--card);border:1px solid var(--line);border-radius:6px;padding:12px;overflow-x:auto}
.kpis{display:flex;flex-wrap:wrap;gap:8px 22px}.kpi b{display:block;font-size:17px;font-variant-numeric:tabular-nums}.kpi span{color:var(--mut);font-size:12px}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{padding:3px 8px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
th{color:var(--mut);font-weight:500;position:sticky;top:0;background:var(--card)}td.l,th.l{text-align:left}
.good{color:var(--good)}.bad{color:var(--bad)}.warn{color:var(--warn)}.mut{color:var(--mut)}
code,pre{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}pre{margin:0;white-space:pre-wrap;word-break:break-all;max-height:220px;overflow:auto}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(420px,1fr));gap:12px}.scroll{max-height:420px;overflow:auto}
svg{display:block}.pill{display:inline-block;padding:0 6px;border-radius:9px;border:1px solid var(--line);font-size:11px}
button,input{font:inherit;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:4px;padding:2px 8px}
</style></head><body>
<header><h1>Run Dashboard</h1><span id="src" class="mut"></span><span id="status" class="mut"></span>
<label class="mut">tag <input id="tag" size="18" placeholder="all"></label><button id="pause">pause</button></header>
<main>
<section id="run"></section>
<section><h2>Feed health</h2><div id="feeds"></div></section>
<div class="grid2"><section><h2>Order latency</h2><div id="lat"></div></section><section><h2>Risk</h2><div id="risk"></div></section></div>
<section><h2>Orders</h2><div id="ordsum"></div><div class="scroll" id="orders"></div></section>
<section><h2>Fills and P&amp;L</h2><div id="fillsum"></div><div id="pnl"></div><div id="tags"></div><div class="scroll" id="fills"></div></section>
<div class="grid2"><section><h2>Replay check</h2><div id="replay"></div></section><section><h2>Boot config (redacted)</h2><div id="boot"></div></section></div>
</main>
<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const iso=t=>t==null?'-':new Date(t).toISOString().replace('T',' ').slice(0,23);
const hms=t=>t==null?'-':new Date(t).toISOString().slice(11,23);
const dur=ms=>ms==null||!isFinite(ms)?'-':ms<1000?ms.toFixed(ms<10?2:0)+' ms':ms<120000?(ms/1000).toFixed(1)+' s':ms<7200000?(ms/60000).toFixed(1)+' m':(ms/3600000).toFixed(1)+' h';
const usd=v=>v==null?'-':(v<0?'-':'')+'$'+Math.abs(v).toFixed(2);
const sgn=v=>v==null?'':v>0?'good':v<0?'bad':'';
const kv=o=>Object.entries(o||{}).map(([k,v])=>'<span class="pill">'+esc(k)+' '+v+'</span>').join(' ')||'<span class="mut">none</span>';
const table=(cols,rows)=>'<table><tr>'+cols.map(c=>'<th class="'+(c[2]||'')+'">'+c[0]+'</th>').join('')+'</tr>'+rows.map(r=>'<tr>'+cols.map(c=>{const v=c[1](r);return '<td class="'+(c[2]||'')+' '+(c[3]?c[3](r):'')+'">'+v+'</td>'}).join('')+'</tr>').join('')+'</table>';
function spark(vals,w=220,h=26){if(!vals.length)return'';const mx=Math.max(...vals,1e-9);const pts=vals.map((v,i)=>(vals.length<2?0:i*w/(vals.length-1)).toFixed(1)+','+(h-1-(v/mx)*(h-2)).toFixed(1)).join(' ');
 return '<svg width="'+w+'" height="'+h+'" viewBox="0 0 '+w+' '+h+'"><polyline fill="none" stroke="var(--acc)" stroke-width="1.2" points="'+pts+'"/></svg>'}
function pnlChart(series,w=900,h=140){if(series.length<1)return'<p class="mut">No settled markets yet.</p>';
 const t0=series[0][0],t1=series[series.length-1][0]||t0+1,ys=series.map(p=>p[1]).concat([0]),lo=Math.min(...ys),hi=Math.max(...ys),sp=(hi-lo)||1;
 const X=t=>(t1===t0?0:(t-t0)/(t1-t0))*(w-60)+50,Y=v=>h-14-((v-lo)/sp)*(h-28);let d='M'+X(t0)+','+Y(0);
 for(const [t,v] of series){d+=' H'+X(t).toFixed(1)+' V'+Y(v).toFixed(1)}
 return '<svg width="100%" viewBox="0 0 '+w+' '+h+'"><line x1="50" x2="'+(w-10)+'" y1="'+Y(0)+'" y2="'+Y(0)+'" stroke="var(--line)"/><path d="'+d+'" fill="none" stroke="var(--acc)" stroke-width="1.5"/>'+
 '<text x="4" y="'+(Y(hi)+4)+'" fill="var(--mut)" font-size="11">'+usd(hi)+'</text><text x="4" y="'+(Y(lo)+4)+'" fill="var(--mut)" font-size="11">'+usd(lo)+'</text>'+
 '<text x="50" y="'+(h-1)+'" fill="var(--mut)" font-size="11">'+iso(t0)+'</text><text x="'+(w-10)+'" y="'+(h-1)+'" text-anchor="end" fill="var(--mut)" font-size="11">'+iso(t1)+'</text></svg>'}
let paused=false,timer=null;
$('pause').onclick=()=>{paused=!paused;$('pause').textContent=paused?'resume':'pause';if(!paused)load()};
$('tag').onchange=()=>load();
async function load(){clearTimeout(timer);try{const tag=$('tag').value.trim();
 const r=await fetch('/api/summary?rows=300'+(tag?'&tag='+encodeURIComponent(tag):''));const s=await r.json();render(s);
 $('status').textContent=(s.loading?'loading... ':'')+(s.follow?'following, ':'')+'updated '+new Date().toLocaleTimeString();}
 catch(e){$('status').textContent='error: '+e.message}
 if(!paused)timer=setTimeout(load,3000)}
function render(s){const r=s.run,o=s.orders,f=s.fills,p=s.replay,k=s.risk;$('src').textContent=s.source||'';
 const out=Object.values(o.outcomes).reduce((a,m)=>{for(const[x,v]of Object.entries(m))a[x]=(a[x]||0)+v;return a},{});
 $('run').innerHTML='<div class="kpis">'+[
  ['machine',esc(r.machine)],['events',r.events.toLocaleString()],['from (UTC)',iso(r.firstT)],['to (UTC)',iso(r.lastT)],['span',dur(r.spanMs)],
  ['boots',r.boots.length],['gaps > '+dur(r.gaps.thresholdMs),r.gaps.count+' <span class="mut">max '+dur(r.gaps.maxMs)+'</span>'],['seq breaks',r.seqBreaks.count],
  ['orders',(o.actions.place||0).toLocaleString()],['fills',f.count.toLocaleString()],['realized','<span class="'+sgn(f.ledger?f.ledger.realized:f.realizedUsd)+'">'+usd(f.ledger?f.ledger.realized:f.realizedUsd)+'</span>'],
  ['replay mismatches',p.checked?'<span class="'+(p.mismatches?'bad':'good')+'">'+p.mismatches+'</span>':'<span class="mut">n/a</span>'],
  ['halted',k.halted?'<span class="bad">'+esc(k.halted)+'</span>':'<span class="good">no</span>']
 ].map(([a,b])=>'<div class="kpi"><span>'+a+'</span><b>'+b+'</b></div>').join('')+'</div>'+
 (r.machineError?'<p class="bad">machine error: '+esc(JSON.stringify(r.machineError))+'</p>':'')+
 '<p>'+kv(r.byKind)+'</p><p class="mut">http requests '+kv(r.http.requests)+' &nbsp; responses '+kv(r.http.responses)+'</p>'+
 (r.gaps.list.length?'<details><summary>gaps ('+r.gaps.count+')</summary>'+table([['from',g=>iso(g.from),'l'],['to',g=>iso(g.to),'l'],['length',g=>dur(g.ms)],['next n',g=>g.n]],r.gaps.list.slice().reverse())+'</details>':'');
 $('feeds').innerHTML=table([['connection',x=>esc(x.conn),'l'],['state',x=>x.open?'open':'closed','l',x=>x.open?'good':'mut'],['msgs in',x=>x.in.toLocaleString()],['out',x=>x.out],
  ['avg/s',x=>x.ratePerSec??'-'],['rate over run',x=>spark(x.rate.perSec),'l'],['last msg',x=>dur(x.lastAgeLogMs)+' <span class="mut">('+dur(x.lastAgeNowMs)+' ago)</span>'],
  ['max silence',x=>dur(x.maxSilenceMs)],['opens',x=>x.opens],['disconnects',x=>x.disconnects,'',x=>x.disconnects?'warn':''],['down',x=>dur(x.downMs)],
  ['history',x=>'<details><summary>'+x.history.length+'</summary><pre>'+esc(x.history.map(h=>iso(h.t)+' '+h.k+(h.url?' '+h.url:'')+(h.code!=null?' code '+h.code:'')+(h.why?' '+h.why:'')+(h.downMs!=null?' (down '+dur(h.downMs)+')':'')).join('\\n'))+'</pre></details>','l']],s.feeds);
 const L=o.latency;$('lat').innerHTML=table([['action',x=>x[0],'l'],['measure',x=>x[1],'l'],['n',x=>x[2].n],['p50',x=>dur(x[2].p50)],['p90',x=>dur(x[2].p90)],['p99',x=>dur(x[2].p99)],['max',x=>dur(x[2].max)]],
  Object.entries(L).flatMap(([t,l])=>[[t,'decide → request',l.decideToRequestMs],[t,'request → response',l.requestToResponseMs],[t,'decide → first outcome',l.decideToOutcomeMs]]).filter(x=>x[2].n));
 $('risk').innerHTML='<p>halted now: '+(k.halted?'<b class="bad">'+esc(k.halted)+'</b>':'<span class="good">no</span>')+'</p>'+
  '<p>gate refusals '+kv(k.refusals)+'</p><p>edge refusals '+kv(k.edgeRefusals)+'</p><p>rejections '+kv(k.rejections)+'</p><p>operator inputs '+kv(k.ctl)+'</p>'+
  ([['halt',k.halts],['latch',k.latches],['kill',k.kills]].flatMap(([w,xs])=>xs.map(x=>[w,x])).length?table([['what',x=>x[0],'l'],['time',x=>iso(x[1].t),'l'],['n',x=>x[1].n],['why',x=>esc(x[1].why),'l']],[['halt',k.halts],['latch',k.latches],['kill',k.kills]].flatMap(([w,xs])=>xs.map(x=>[w,x]))):'')+
  (Object.keys(k.notes).length?'<p>machine notes '+kv(k.notes)+'</p>':'')+(k.lastNotes.length?'<pre>'+esc(k.lastNotes.join('\\n'))+'</pre>':'');
 $('ordsum').innerHTML='<p>actions '+kv(o.actions)+'</p>'+Object.entries(o.outcomes).map(([t,m])=>'<p>'+esc(t)+' outcomes '+kv(m)+'</p>').join('')+
  (Object.keys(o.rejectReasons).length?'<p>reject reasons '+kv(o.rejectReasons)+'</p>':'')+(Object.keys(o.closeReasons).length?'<p>close reasons '+kv(o.closeReasons)+'</p>':'')+
  '<p class="mut">latest '+o.rows.length+' of '+o.rowsKept+' kept rows</p>';
 const oc={acked:'good',filled:'good',rejected:'bad',unknown:'warn',pending:'mut'};
 $('orders').innerHTML=table([['time',x=>hms(x.t),'l'],['type',x=>esc(x.type),'l'],['cid',x=>'<code>'+esc(x.cid)+'</code>','l'],['tag',x=>esc(x.tag),'l'],['side',x=>esc(x.side),'l'],['size',x=>x.size??''],['price',x=>x.price??''],['tif',x=>esc(x.tif),'l'],
  ['request',x=>x.url?'<code>'+esc(x.url)+'</code>':'<span class="mut">none</span>','l'],['status',x=>x.status??''],['decide→req',x=>dur(x.decideToReqMs)],['rtt',x=>dur(x.rttMs)],['outcome',x=>x.outcome,'l',x=>oc[x.outcome]],['filled',x=>x.filled||''],['reason',x=>esc(x.reason||x.closed||''),'l']],o.rows);
 $('fillsum').innerHTML='<p>'+f.count+' fills ours, '+f.foreign+' on the account not ours, '+f.duplicates+' duplicates. Realized from fills and results: <b class="'+sgn(f.realizedUsd)+'">'+usd(f.realizedUsd)+'</b> over '+f.settledMarkets+' settled markets, '+f.openMarkets+' open.'+
  (f.ledger?' Machine ledger: realized <b class="'+sgn(f.ledger.realized)+'">'+usd(f.ledger.realized)+'</b>, open (marked) '+usd(f.ledger.open)+'.':'')+' <span class="mut">Markouts vs '+esc(f.markoutSource)+'.</span></p>';
 $('pnl').innerHTML=pnlChart(f.pnlSeries);
 $('tags').innerHTML=table([['tag',x=>esc(x.tag),'l'],['fills',x=>x.fills],['buy/sell',x=>x.buys+'/'+x.sells],['shares',x=>x.shares],['notional',x=>usd(x.notionalUsd)],['fees',x=>usd(x.feesUsd)],['realized',x=>usd(x.realizedUsd),'',x=>sgn(x.realizedUsd)],
  ...[0,1,2].map(i=>['markout '+['1s','5s','30s'][i]+' ¢/sh',x=>x.markout[i].centsPerShare==null?'-':x.markout[i].centsPerShare.toFixed(2)+' <span class="mut">'+usd(x.markout[i].usd)+'</span>','',x=>sgn(x.markout[i].centsPerShare)])],f.byTag);
 $('fills').innerHTML=table([['time',x=>hms(x.t),'l'],['tag',x=>esc(x.tag),'l'],['cid',x=>'<code>'+esc(x.cid)+'</code>','l'],['side',x=>x.side,'l'],['size',x=>x.size],['price ¢',x=>x.price],['fee',x=>x.fee],['mid ¢',x=>x.mid??'-'],
  ...[0,1,2].map(i=>['mk '+['1s','5s','30s'][i],x=>x.markout[i]??'-','',x=>sgn(x.markout[i])]),['realized',x=>usd(x.realized),'',x=>sgn(x.realized)]],f.rows);
 $('replay').innerHTML=p.checked?'<div class="kpis"><div class="kpi"><span>logged acts</span><b>'+p.acts+'</b></div><div class="kpi"><span>mismatches</span><b class="'+(p.mismatches?'bad':'good')+'">'+p.mismatches+'</b></div><div class="kpi"><span>pending</span><b>'+p.pending+'</b></div></div>'+
  (p.error?'<p class="bad">'+esc(JSON.stringify(p.error))+'</p>':'')+(p.examples.length?table([['n',x=>x.n],['logged',x=>'<code>'+esc(x.logged)+'</code>','l'],['machine',x=>'<code>'+esc(x.expected)+'</code>','l']],p.examples):''):
  '<p class="mut">No machine (run with --machine or a log whose boot config names a trader or maker).</p>';
 $('boot').innerHTML=r.boots.map(b=>'<p class="mut">n='+b.n+' '+iso(b.t)+'</p><pre>'+esc(JSON.stringify(b.cfg,null,1))+'</pre>').join('')||'<p class="mut">No boot event.</p>';
}
load();
</script></body></html>`;
