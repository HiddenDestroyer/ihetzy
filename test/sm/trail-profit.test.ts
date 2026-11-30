// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
import assert from 'node:assert/strict';
import test from 'node:test';
import { TradingMachine as Strict } from '../../src/sm/machine.ts';
import { TradingMachine as Legacy } from './trail-legacy-machine.fixture.ts';
import type { Action } from '../../src/core/events.ts';
import type { Update } from '../../src/sm/state.ts';
import type { Wanted, Strategy } from '../../src/sm/strategy/types.ts';

// Illustrative round numbers: a ledger at its high-water mark of 500 and trailing steps at 100 / 200 / 300 below it.
const T = 300, INITIAL_PEAK = 500, LOSS_STOP = 250;
const risk = { maxCycleUsd: 150, maxSymbolUsd: 300, maxTotalUsd: 500, maxSharesPerOrder: 100,
  maxActionsPerSec: 1000, lossStopUsd: LOSS_STOP, lossBudget: true, lossBudgetProfit: true,
  halfSizeDdUsd: 100, quarterSizeDdUsd: 200, trailStopUsd: T, knownCyclesOnly: true };
type Place = Extract<Action, { type: 'place' }>;
type C = { cond: string; up: string; down: string; paid: number; upShares: number; downShares: number; reserve: number; outcome?: 'Up'|'Down' };
type O = { a: Place; filled: number; missing: number; done: boolean };

// This oracle independently prices cash paid and binary payouts from emitted orders/account events.
// It never reads machine cost/reserve/position/realized maps or calls machine.pnl() to derive its expected ledger.
class Oracle {
  cycles = new Map<string,C>(); orders = new Map<string,O>(); seen = new Set<string>(); peak: number;
  readonly baseline: number;
  constructor(baseline: number, peak: number) { this.baseline=baseline; this.peak = Math.max(baseline,peak); }
  apply(u: Update): void {
    if (u.u==='cycle') this.cycles.set(u.cond,{cond:u.cond,up:u.up,down:u.down,paid:0,upShares:0,downShares:0,reserve:0});
    if (u.u==='sent' && u.a.type==='place') this.orders.set(u.a.cid,{a:u.a,filled:0,missing:0,done:false});
    if (u.u==='fill') {
      if (u.fillId && this.seen.has(u.fillId)) return;
      if (u.fillId) this.seen.add(u.fillId);
      const o=this.orders.get(u.cid!); assert.ok(o,'fill attributed to an emitted order');
      const c=this.cycles.get(o.a.market)!;
      const explained=Math.min(o.missing,u.size); o.missing-=explained; c.reserve-=explained*o.a.price/100;
      c.paid+=u.size*u.price/100;
      if(u.token===c.up)c.upShares+=u.size; else c.downShares+=u.size;
      o.filled+=u.size; if(o.filled>=o.a.size-1e-9)o.done=true;
    }
    if (u.u==='cancelled' || u.u==='rejected') {
      const o=this.orders.get(u.cid!); if(o && !o.done) {
        if(u.u==='cancelled' && u.remaining!==undefined) {
          o.missing=Math.max(0,o.a.size-u.remaining-o.filled);
          this.cycles.get(o.a.market)!.reserve+=o.missing*o.a.price/100;
        }
        o.done=true;
      }
    }
    if(u.u==='result')this.cycles.get(u.cond)!.outcome=u.outcome;
    this.peak=Math.max(this.peak,this.realized());
  }
  realized(): number {
    let r=this.baseline;
    for(const c of this.cycles.values())if(c.outcome)r+=(c.outcome==='Up'?c.upShares:c.downShares)-c.paid-c.reserve;
    return r;
  }
  futureCost(): number {
    let a=0;
    for(const c of this.cycles.values())if(!c.outcome)a+=c.paid+c.reserve;
    for(const o of this.orders.values())if(!o.done)a+=(o.a.size-o.filled)*o.a.price/100;
    return a;
  }
}
function harness(R=INITIAL_PEAK,P=INITIAL_PEAK,extra: Record<string,unknown>={}) {
  let next: Wanted|null=null, now=0;
  const strategy: Strategy={name:'oracle',desired(_s,_t,u){if(u.u!=='timer'||!next)return[];const w=next;next=null;return[w];}};
  const m=new Strict([strategy],{priorRealizedUsd:R,priorPeakUsd:P,risk:{...risk,...extra}});
  const oracle=new Oracle(R,P);
  const feed=(u: Omit<Update,'t'>|Update) => {
    const x={...u,t:++now} as Update;
    const out=m.step(x); oracle.apply(x);
    for(const a of out)oracle.apply({t:now,u:'sent',a});
    return out;
  };
  const cycle=(id:string,sym='Crypto.ETH/USD')=>feed({u:'cycle',cond:id,up:id+'u',down:id+'d',series:id,sym,refAt:0,obsAt:1e9} as Update);
  const buy=(id:string,size:number,price:number,up=true)=>{
    next={cond:id,token:id+(up?'u':'d'),side:'BUY',price,size,tif:'FAK',tag:'oracle'};
    return feed({u:'timer'}).find((a):a is Place=>a.type==='place');
  };
  const check=()=>{
    const r=oracle.realized(), a=oracle.futureCost();
    assert.ok(Math.abs(m.pnl().realized-r)<1e-7,`independent ledger ${r} != ${m.pnl().realized}`);
    assert.ok(Math.abs(m.peakUsd-oracle.peak)<1e-7,'independent realized peak');
    assert.ok(r-a>=oracle.peak-T-1e-7,`future zero-payout floor violated: R=${r} A=${a} P=${oracle.peak}`);
    assert.ok(r-a>=-LOSS_STOP-1e-7,'old absolute loss floor');
  };
  return {m,oracle,feed,cycle,buy,check};
}
function fill(h:ReturnType<typeof harness>,a:Place,size:number,price:number,id:string){return h.feed({u:'fill',cid:a.cid,token:a.token,side:'BUY',price,size,fee:0,fillId:id} as Update);}

test('pending premium is reserved before any fill; partial favorable fills preserve independent final floor',()=>{
  const h=harness();h.cycle('a');h.cycle('b','Crypto.SOL/USD');h.cycle('c','Crypto.BTC/USD');h.cycle('d','Crypto.BTC/USD');
  // 3 x 100 x 0.99 = 297 of premium fits the 300 trail room; another 50 x 0.99 does not
  const a=h.buy('a',100,99)!; const b=h.buy('b',100,99)!; const c=h.buy('c',100,99)!;
  assert.ok(a&&b&&c);h.check();
  assert.equal(h.buy('d',50,99),undefined);assert.equal(h.m.blocked.get('trail_budget'),1);
  fill(h,a,60,40,'p1');h.check();
  h.feed({u:'cancelled',cid:a.cid,reason:'user_cancel',remaining:40} as Update);h.check();
  fill(h,b,100,10,'p2');h.check();fill(h,c,100,25,'p3');h.check();
  for(const id of ['c','a','b']){h.feed({u:'result',cond:id,outcome:'Down'} as Update);h.check();}
});

test('missing-fill reserves are charged at settlement and explained by late partial fills, including a new peak',()=>{
  const h=harness();h.cycle('a');h.cycle('b','Crypto.SOL/USD');
  const a=h.buy('a',100,70)!; const b=h.buy('b',100,40)!;
  fill(h,a,20,30,'seen');h.check();
  h.feed({u:'cancelled',cid:a.cid,reason:'user_cancel',remaining:20} as Update);h.check();
  assert.ok(Math.abs(h.m.st.reserve.get('a')!-42)<1e-7);
  h.feed({u:'result',cond:'a',outcome:'Up'} as Update);h.check();
  fill(h,a,30,25,'late-1');h.check();fill(h,a,30,20,'late-2');h.check();
  fill(h,b,100,10,'cheap');h.check();h.feed({u:'result',cond:'b',outcome:'Up'} as Update);h.check();
  assert.ok(h.m.peakUsd>INITIAL_PEAK,'winning settlement and late fill raise realized high');
});

test('terminal FILLED missing-fill reserve and later explanation preserve floor across result-before-terminal',()=>{
  const h=harness();h.cycle('a'); const a=h.buy('a',100,50)!;
  h.feed({u:'result',cond:'a',outcome:'Down'} as Update);
  // The whole unseen part of an unfinished BUY is charged as soon as its cycle resolves (not only after the terminal
  // timeout), so a checkpoint taken in between already carries it.
  { const o=h.oracle.orders.get(a.cid)!;o.done=true;o.missing=100;h.oracle.cycles.get('a')!.reserve=50; }
  h.check();
  h.feed({u:'terminal',cid:a.cid,status:'FILLED'} as Update);
  // Terminal timeout can realize the missing premium on any non-tick update, not just timer.
  h.m.step({t:4000,u:'bybit',sym:'BTCUSDT',b:100,a:101});
  const o=h.oracle.orders.get(a.cid)!;o.done=true;o.missing=100;h.oracle.cycles.get('a')!.reserve=50;
  h.oracle.peak=Math.max(h.oracle.peak,h.oracle.realized());h.check();
  // Use a time beyond the earlier synthetic terminal timeout for the late fill.
  h.m.step({t:4001,u:'fill',cid:a.cid,token:a.token,side:'BUY',price:40,size:50,fee:0,fillId:'terminal-late'});
  h.oracle.apply({t:4001,u:'fill',cid:a.cid,token:a.token,side:'BUY',price:40,size:50,fee:0,fillId:'terminal-late'});h.check();
});

test('inherited over-budget exposure blocks additions without claiming a retroactive floor',()=>{
  const restore=[{cond:'old',up:'ou',down:'od',series:'old',sym:'Crypto.ETH/USD',refAt:0,obsAt:1e6,cost:0,reserve:460,positions:{}}];
  const m=new Strict([],{priorRealizedUsd:INITIAL_PEAK,priorPeakUsd:INITIAL_PEAK,risk:{...risk,maxTotalUsd:1000,maxCycleUsd:1000,maxSymbolUsd:1000},restore});
  m.step({t:1,u:'cycle',cond:'new',up:'nu',down:'nd',series:'new',sym:'Crypto.SOL/USD',refAt:0,obsAt:1e6});
  const a:Place={type:'place',cid:'probe',market:'new',token:'nu',side:'BUY',price:10,size:1,tif:'FAK',tag:'probe'};
  assert.equal(m.gate(a,2),'halted'); assert.equal(m.halted,'unresolved:restored_execution_unknown:old');
  assert.ok(m.pnl().realized-460<m.peakUsd-T,'inherited invariant is already breached; no retroactive guarantee');
  // A complying inherited premium with known payout can resolve without resetting the prior peak.
  const good=new Strict([],{priorRealizedUsd:INITIAL_PEAK,priorPeakUsd:INITIAL_PEAK,risk,restore:[{...restore[0],reserve:0,cost:250,positions:{ou:500}}]});
  good.step({t:3,u:'result',cond:'old',outcome:'Up'});assert.equal(good.peakUsd,INITIAL_PEAK+250);assert.equal(good.pnl().realized,INITIAL_PEAK+250);
});

test('trailing keys absent or null preserve legacy emitted actions and accounted cashflow',()=>{
  for(const optional of [{},{halfSizeDdUsd:null,quarterSizeDdUsd:null,trailStopUsd:null}]){
    let w:Wanted|null=null;
    const strategy:Strategy={name:'legacy',desired(){if(!w)return[];const x=w;w=null;return[x];}};
    const base={...risk,halfSizeDdUsd:undefined,quarterSizeDdUsd:undefined,trailStopUsd:undefined,...optional};
    const l=new Legacy([strategy as never],{priorRealizedUsd:400,priorPeakUsd:600,risk:base as any});
    const s=new Strict([strategy],{priorRealizedUsd:400,priorPeakUsd:600,risk:base as any});
    const same=(u:Update)=>{const x=l.step(u); const y=s.step(u); assert.deepEqual(y,x);assert.deepEqual(s.pnl(),l.pnl());};
    same({t:1,u:'cycle',cond:'a',up:'au',down:'ad',series:'a',sym:'Crypto.ETH/USD',refAt:0,obsAt:1e6});
    // Both machines ask the same deterministic candidate separately.
    const wanted:Wanted={cond:'a',token:'au',side:'BUY',price:60,size:100,tif:'FAK',tag:'legacy'};
    w=wanted;const out=l.step({t:2,u:'timer'});w=wanted;assert.deepEqual(s.step({t:2,u:'timer'}),out);
    const a=out[0] as Place;
    same({t:3,u:'fill',cid:a.cid,token:a.token,side:'BUY',price:55,size:100,fee:0,fillId:'legacy-fill'});
    same({t:4,u:'result',cond:'a',outcome:'Up'});same({t:5,u:'timer'});
    assert.equal(s.st.sizeScale,1);assert.equal(s.risk.trailStopUsd,Infinity);
  }
});

test('seeded random binary cashflow paths preserve strict settlement floor after every event',()=>{
  let cases=0,emitted=0,events=0,newPeaks=0;const factors=new Set<number>();
  for(let seed=1;seed<=120;seed++){
    let x=Math.imul(seed,2654435761)>>>0;const rand=()=>{x=(Math.imul(x,1664525)+1013904223)>>>0;return x/4294967296;};
    const integer=(n:number)=>Math.floor(rand()*n);
    const h=harness(INITIAL_PEAK-integer(280));h.check();
    for(let wave=0;wave<12;wave++){
      const scheduled:{a:Place;late:number;latePrice:number;outcome:'Up'|'Down';after:boolean}[]=[];
      for(let k=0;k<6;k++){
        const id=`${seed}-${wave}-${k}`;h.cycle(id,['Crypto.BTC/USD','Crypto.ETH/USD','Crypto.SOL/USD'][k%3]);
        const a=h.buy(id,1+integer(100),5+integer(95),rand()<.5);cases++;h.check();factors.add(h.m.st.sizeScale);
        if(!a)continue;emitted++;
        const first=Math.floor(a.size*(.1+rand()*.8)*100)/100,missing=Math.floor((a.size-first)*rand()*100)/100;
        fill(h,a,first,1+integer(a.price),`${id}-first`);h.check();events++;
        // Cancellation reports some unobserved execution; the remainder never executed.
        h.feed({u:'cancelled',cid:a.cid,reason:'user_cancel',remaining:a.size-first-missing} as Update);h.check();events++;
        scheduled.push({a,late:missing,latePrice:1+integer(a.price),outcome:rand()<.5?'Up':'Down',after:rand()<.5});
      }
      // Permute cycle results and late fill explanations to exercise correlated/same-wave outcomes.
      for(let i=scheduled.length-1;i>0;i--){const j=integer(i+1);[scheduled[i],scheduled[j]]=[scheduled[j],scheduled[i]];}
      for(const q of scheduled){
        const explain=()=>{if(q.late>0){fill(h,q.a,q.late,q.latePrice,`${q.a.market}-late`);h.check();events++;}};
        if(!q.after)explain();h.feed({u:'result',cond:q.a.market,outcome:q.outcome} as Update);h.check();events++;
        if(q.after)explain();
      }
      h.check();if(h.m.peakUsd>INITIAL_PEAK)newPeaks++;
    }
    assert.equal(h.oracle.futureCost(),0,'all sent orders/fills/reserves settled at end');h.check();
  }
  assert.ok(emitted>1000);assert.ok(newPeaks>0);assert.deepEqual([...factors].sort(),[.25,.5,1]);
  console.log(JSON.stringify({randomPaths:120,orderAttempts:cases,emitted,accountEvents:events,wavesWithNewPeak:newPeaks,factors:[...factors].sort()}));
});
