// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
// Order identity across delayed cancel results, provisional rows and price matches, and markets-document gating of
// discovery. The refused-replacement case builds the adapter as the live process does (discovery from the machine's
// last accepted markets document, `seedRows`), not from the raw file, and writes its fixture to a temporary directory.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MakerState } from '../../src/mm/state.ts';
import { LiveMmExecutor } from '../../src/mm/exec.ts';
import { AgaraVenue } from '../../src/venue/agara.ts';
import { Edge, makerDoc, mkt, cancelFrame, fillFrame, fairsDoc, SUBSCRIBED, T0 } from './helpers.ts';
import { planMarket } from '../../src/mm/plan.ts';
import type { Event } from '../../src/core/events.ts';
import type { MmOrder, MmAction, CtlIn } from '../../src/mm/types.ts';
import type { PlaceResult } from '../../src/engine/types.ts';

const SAFE = true; // the safe invariant, unconditionally
const M = mkt(1, { lp: null });
const turns = async (n = 8) => { for (let i = 0; i < n; i++) await new Promise<void>(r => setImmediate(r)); };
const place = (cid = 'p', size = 10): Extract<MmAction, {type:'place'}> => ({ type:'place', cid, market:M.id, token:M.yesToken, side:'BUY', price:40, size, postOnly:true, tif:'GTC', tag:'q1' });
const pending = (cid = 'p', size = 10): MmOrder => ({ cid, marketId:M.id, token:M.yesToken, outcome:'YES', side:'BUY', price:40, size, remaining:size, state:'pending', sentT:T0, placedAt:T0, tag:'q1' });
class StateHarness {
  st = new MakerState(); n = 0; clock = T0;
  ctl(c: CtlIn | Record<string, unknown>) { return this.st.decode({ k:'in', c:'ctl', d:JSON.stringify(c), t:this.clock, n:++this.n } as Event); }
  frame(d: string) { return this.st.decode({ k:'in', c:'agara-acct', d, t:this.clock, n:++this.n } as Event); }
  init() { this.ctl({op:'doc',name:'maker',body:makerDoc({restLagMs:35_000})}); this.ctl({op:'markets',markets:[M],reqT:this.clock}); this.account([]); }
  account(rows: {oid:string,remaining:number}[]) { return this.ctl({ op:'account',reqT:this.clock,cash:1000,positions:[],orders:rows.map(r => ({...r,token:M.yesToken,side:'BUY',price:40})) }); }
}

test('delayed immutable-A cancel result must not close the rebound p -> B', async t => {
  const s = new StateHarness(); s.init();
  s.clock = T0 + 1000; s.account([{oid:'A',remaining:10}]);
  let placed!: (r:PlaceResult[])=>void;
  let cancelled!: (r:string[])=>void;
  const requests:string[][]=[];
  const live=new Set(['A']);
  const venue={place:()=>new Promise<PlaceResult[]>(r=>placed=r),cancel:(ids:string[])=>{requests.push(ids); return new Promise<string[]>(r=>cancelled=r);},cancelAll:async()=>{},listOpenOrders:async()=>[]};
  const x=new LiveMmExecutor({venue,killFile:'/nonexistent-mm-identity-KILL',now:()=>s.clock,orderOf:cid=>s.st.own.get(cid),emit:e=>{if(e.k==='in'&&e.c==='ctl')s.ctl(JSON.parse(e.d));}});
  x.observe({k:'in',c:'ctl',d:JSON.stringify({op:'markets',markets:[M],reqT:s.clock}),t:s.clock,n:1});
  const a=s.st.own.get('adopt:A')!; s.st.markCancelling(a,s.clock); x.execute({type:'cancel',cid:a.cid}); await turns();
  s.st.addPending(pending()); x.execute(place()); await turns();
  s.clock=T0+35_000; s.account([{oid:'A',remaining:10}]);
  assert.equal(s.st.own.get('p')?.oid,undefined); assert.equal(s.st.byOid.get('A'),'adopt:A'); // no binding by key
  s.clock=T0+36_000; live.delete('A'); s.frame(cancelFrame('A',M.yesToken,'BUY',40,'USER_CANCELLED'));
  assert.equal(s.st.own.get('p')?.oid,undefined);
  s.clock=T0+37_000; live.add('B'); placed([{ok:true,id:'B'}]); await turns();
  assert.equal(s.st.own.get('p')?.oid,'B');
  s.clock=T0+38_000; cancelled(['A']); await turns();
  s.clock=T0+75_000; s.account([{oid:'B',remaining:10}]);
  const result={requests,live:[...live],stateIds:[...s.st.byOid.keys()],closedB:(s.st as any).closed.has("B"),cid:s.st.own.get('p')};
  t.diagnostic(JSON.stringify(result)); x.inhibit('done'); await x.stop();
  if(SAFE) assert.ok(s.st.byOid.has('B'),'cancel acknowledgement for immutable A may not close a later B binding');
  else {assert.deepEqual(requests,[['A']]);assert.deepEqual(result.stateIds,[]);assert.equal(result.closedB,true);}
});

test('full-fill provisional row must not discharge distinct unanswered original', async t => {
  const s=new StateHarness();s.init();s.st.addPending(pending());
  let placed!:(r:PlaceResult[])=>void;
  const venue={place:()=>new Promise<PlaceResult[]>(r=>placed=r),cancel:async()=>[],cancelAll:async()=>{},listOpenOrders:async()=>[]};
  const x=new LiveMmExecutor({venue,killFile:'/nonexistent-mm-identity-KILL',now:()=>s.clock,orderOf:cid=>s.st.own.get(cid),emit:e=>{if(e.k==='in'&&e.c==='ctl')s.ctl(JSON.parse(e.d));}});
  x.observe({k:'in',c:'ctl',d:JSON.stringify({op:'markets',markets:[M],reqT:s.clock}),t:s.clock,n:1});x.execute(place());await turns();
  s.clock=T0+34_000;s.frame(fillFrame('A',M.yesToken,'BUY',40,10));
  s.clock=T0+35_000;s.account([{oid:'A',remaining:10}]);
  const retained=s.st.own.has('p');const inFlight=x.inFlight();
  s.clock=T0+36_000;placed([{ok:true,id:'B'}]);await turns();
  t.diagnostic(JSON.stringify({retained,inFlight,stateIds:[...s.st.byOid.keys()],notes:s.st.notes}));x.inhibit('done');await x.stop();
  if(SAFE) {assert.equal(retained,true,'zero remaining on A proves A filled, not p');assert.equal(s.st.byOid.get('B'),'p');}
  else {assert.equal(retained,false);assert.equal(inFlight,1);assert.deepEqual([...s.st.byOid.keys()],[]);}
});

test('small price-match must retain unanswered full-size exposure', t => {
  const s=new StateHarness();s.init();s.st.addPending(pending('p',100));
  s.clock=T0+35_000;s.account([{oid:'A',remaining:10}]);
  const represented=[...s.st.own.values()].reduce((sum,o)=>sum+o.remaining*o.price/100,0);
  const desired={marketId:M.id,token:M.yesToken,outcome:'YES' as const,side:'BUY' as const,price:30,size:120};
  const p=planMarket(M,[desired],[...s.st.own.values()],{sideCap:40,minShares:10},()=>0,s.clock);
  t.diagnostic(JSON.stringify({represented,originalPremium:40,unrelatedA:4,order:s.st.own.get('p'),plan:p}));
  if(SAFE) assert.ok(represented>=40,'price match cannot reduce the original unanswered exposure from $40 to $4');
  else {assert.equal(represented,4);assert.ok(p.placeFirst.length>0);}
});

test('refused raw replacement must not remove all accepted markets from production discovery', async t => {
  const b=mkt(2);const file=join(mkdtempSync(join(tmpdir(),'mm-identity-')),'markets.json');
  const old={markets:[{condition_id:M.id,slug:M.slug,event_slug:M.eventSlug,family:M.family}]};
  const bad={markets:[{condition_id:b.id,slug:b.slug,event_slug:b.eventSlug,family:b.family,manual_position:[]}]};
  const raw=(m:typeof M)=>({id:`market-${m.id}`,condition_id:m.id,question:m.title,is_accepting_orders:true,neg_risk_id:null,outcomes:[{index:0,token_id:m.yesToken},{index:1,token_id:m.noToken}],engine_config:{tick_size:1,price_scale:100,size_scale:1000,min_price:1,max_price:99},event:{slug:m.eventSlug}});
  const adapter=Object.create(AgaraVenue.prototype);
  Object.assign(adapter,{opt:{marketsFile:file,seedRows:()=>{const d=e.m.st.doc('markets') as {markets?:never[]}|undefined;return d?.markets??null;}},readPacer:{wait:async()=>{}},byToken:new Map(),byCondition:new Map(),eventEnd:new Map(),rest:{listAllMarkets:async()=>[M,b].map(raw),listAllEvents:async()=>[],getLpIncentives:async()=>({eligible:true,epoch_date:'2099-01-01',epoch_ends_at:'2099-01-02T00:00:00Z',markets:[]})}});
  const e=new Edge({markets:[M],cash:2000,fairs:{[M.id]:0.5,[b.id]:0.5}});e.boot();e.ctl({op:'doc',name:'markets',body:old});
  writeFileSync(file,JSON.stringify(bad));e.ctl({op:'doc',name:'markets',body:bad});assert.deepEqual(e.m.st.doc('markets'),old);
  const discovered=await adapter.listMarkets();e.markets=discovered;e.t+=1000;e.ctl({op:'markets',reqT:e.t,markets:discovered});
  t.diagnostic(JSON.stringify({accepted:e.m.st.doc('markets'),discovered:discovered.map((m:typeof M)=>m.id),managed:[...e.m.st.mkts.keys()],remaining:[...e.orders.keys()]}));
  if(SAFE) assert.ok(e.m.st.market(M.id),'last accepted A remains quote eligible when raw replacement B is refused');
  else {assert.equal(discovered.length,1);assert.equal(discovered[0].id,b.id);assert.equal(e.m.st.mkts.size,0);assert.equal(e.orders.size,0);}
  // Once the new B document is valid and accepted, the cached discovery is immediately usable: no permanent gate.
  e.ctl({op:'doc',name:'markets',body:{markets:[{condition_id:b.id,slug:b.slug,event_slug:b.eventSlug,family:b.family}]}});
  // the next discovery (the live process starts one as soon as a markets document is accepted) reads it
  const next=await adapter.listMarkets();e.markets=next;e.t+=1000;e.ctl({op:'markets',reqT:e.t,markets:next});
  assert.ok(e.m.st.market(b.id),'a valid accepted new row is admitted from the latest discovery');
});

test('initially refused markets document must gate raw rows without a previous accepted document', t => {
  const e=new Edge({markets:[M],cash:2000,fairs:{[M.id]:0.5},positions:[{marketId:M.id,yes:100,no:0,costYes:50,costNo:0}]});
  e.feed({k:'boot',v:1,cfg:{mm:{profile:'v2'}}});
  e.ctl({op:'doc',name:'maker',body:makerDoc()});
  e.ctl({op:'doc',name:'fairs',body:fairsDoc({[M.id]:0.5})});
  e.ctl({op:'doc',name:'markets',body:{markets:[{condition_id:M.id,manual_position:[]}]}});
  assert.equal(e.m.st.acceptedDoc('markets'),undefined);
  e.manual=true;e.ctl({op:'markets',reqT:e.t,markets:[M]});e.snapshot(M.id);e.acct(SUBSCRIBED);e.manual=false;e.flush();
  const reservedSells=[...e.orders.values()].filter(o=>o.side==='SELL').reduce((sum,o)=>sum+o.remaining,0);
  t.diagnostic(JSON.stringify({managed:[...e.m.st.mkts.keys()],reservedSells,accepted:e.m.st.acceptedDoc('markets')}));
  if(SAFE) {assert.equal(e.m.st.mkts.size,0,'no market is eligible without an accepted markets document');assert.equal(reservedSells,0);}
  else {assert.equal(e.m.st.mkts.size,1);assert.ok(reservedSells>0);}
});
