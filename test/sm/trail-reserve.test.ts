// 📡 Signals → https://194-242-56-10.sslip.io/m/gh
// Pure state-machine guards. No network/executor/credential code runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { State as CandidateState } from '../../src/sm/state.ts';
import { TradingMachine as CandidateMachine } from '../../src/sm/machine.ts';
import { TraderMachine as CandidateTrader } from '../../src/core/machines/trader.ts';
import { TraderMachine as OriginalTrader } from './trail-legacy-trader.fixture.ts';
import { TradingMachine as OriginalMachine } from './trail-legacy-machine.fixture.ts';
import { replay } from '../../src/core/replay.ts';
import type { Action, Event } from '../../src/core/events.ts';
const U='777',D='888',C='C',T=1_000_000;
const close=(a:number,b:number)=>assert.ok(Math.abs(a-b)<1e-8,`${a} != ${b}`);
const order=(cid='one',size=100,price=52):Extract<Action,{type:'place'}>=>({type:'place',cid,market:C,token:U,side:'BUY',price,size,tif:'FAK',tag:'btc-lead:up'});
function make(strict=true){const s=new CandidateState();s.strictReserves=strict;s.apply({t:T,u:'cycle',cond:C,up:U,down:D,series:'eth5m',sym:'Crypto.ETH/USD',refAt:T,obsAt:T+300_000});return s;}
const row={cond:C,up:U,down:D,series:'eth5m',sym:'Crypto.ETH/USD',refAt:T,obsAt:T+300_000,cost:12.5,reserve:39,positions:{[U]:25,[D]:0}};
for(const status of ['MATCHED','FILLED','CANCELLED','KILLED'])test(`strict ${status} unknown execution reserves and latches`,()=>{
 const s=make();s.apply({t:T+1,u:'sent',a:order()});s.apply({t:T+2,u:'ack',cid:'one',oid:'old',status,terminal:true});
 s.apply({t:T+3,u:'fill',cid:'one',fillId:'a',token:U,side:'BUY',price:50,size:25,fee:0});s.apply({t:T+4000,u:'timer'});
 close(s.reserve.get(C)!,39);assert.equal(s.unresolved,'terminal_fill_unknown:one');assert.equal(s.orders.size,0);
});
test('strict restored aggregate reserve halts at construction and produces no order',()=>{
 const m=new CandidateMachine([],{risk:{halfSizeDdUsd:300},restore:[row]});
 assert.equal(m.st.strictReserves,true);assert.equal(m.halted,'unresolved:restored_execution_unknown:C');assert.deepEqual(m.candidates(T+100),[]);
 assert.equal(m.gate(order(),T+100),'halted');close(m.st.reserve.get(C)!,39);
 const tm=new CandidateTrader();tm.update({n:1,t:T+100,k:'boot',v:1,cfg:{trader:{strategy:{name:'place-cancel',cfg:{size:10,minSecondsLeft:1}},risk:{trailStopUsd:50},cidPrefix:'rest.'},restore:[row]}});
 assert.equal(tm.inner!.halted,'unresolved:restored_execution_unknown:C');
 assert.deepEqual(tm.update({n:2,t:T+700,k:'in',c:'agara-mkt-0',d:JSON.stringify({op:'update',channel:'orderbook',token_id:U,sequence:1,data:{kind:'snapshot',bids:[[49,10000]],asks:[[50,10000]],tick_size:1,price_scale:100,size_scale:100}})}),[]);
});
for(const risk of [{}, {halfSizeDdUsd:null,quarterSizeDdUsd:null,trailStopUsd:null}])test(`legacy keys ${Object.keys(risk).length?'null':'absent'} keep reserve behavior`,()=>{
 const a=new CandidateMachine([],{risk:risk as any,restore:[row]}),b=new OriginalMachine([],{risk:risk as any,restore:[row]});
 assert.equal(a.st.strictReserves,false);assert.equal(a.halted,b.halted);assert.deepEqual(a.st.openRows(),b.st.openRows());
 const s=make(false);s.apply({t:T+1,u:'sent',a:order()});s.apply({t:T+2,u:'ack',cid:'one',oid:'old',status:'MATCHED',terminal:true});s.apply({t:T+4000,u:'timer'});
 assert.equal(s.unresolved,null);close(s.reserve.get(C)!,52);
 for(let i=0;i<500;i++){const a=order(`new${i}`,1,1);s.apply({t:T+4001+i,u:'sent',a});s.apply({t:T+4001+i,u:'cancelled',cid:a.cid,reason:'FAK_REMAINDER',remaining:1});}
 assert.equal(s.closed.has('one'),false); // preserve historical pruning when disabled
});
for(const afterResult of [false,true])test(`strict late 100 after 500 retires recovers exact $50 (${afterResult?'after':'before'} result)`,()=>{
 const s=make();s.apply({t:T+1,u:'sent',a:order()});s.apply({t:T+2,u:'ack',cid:'one',oid:'old',status:'MATCHED',terminal:true});s.apply({t:T+4000,u:'timer'});
 for(let i=0;i<500;i++){const a=order(`new${i}`,1,1);s.apply({t:T+4001+i,u:'sent',a});s.apply({t:T+4001+i,u:'cancelled',cid:a.cid,reason:'FAK_REMAINDER',remaining:1});}
 assert.equal(s.closed.has('one'),true);assert.equal(s.closed.size,500);
 if(afterResult)s.apply({t:T+5000,u:'result',cond:C,outcome:'Up'});
 s.apply({t:T+6000,u:'fill',oid:'old',fillId:'late',token:U,side:'BUY',price:50,size:100,fee:0});
 if(!afterResult)s.apply({t:T+7000,u:'result',cond:C,outcome:'Up'});
 close(s.ownPnl().realized,50);assert.equal(s.reserve.size,0);
 assert.equal(s.unresolved,'terminal_fill_unknown:one'); // a late fill does not silently clear the operator latch
});
test('strict complete partial fills/cancellation do not latch',()=>{
 const s=make();s.apply({t:T+1,u:'sent',a:order()});s.apply({t:T+2,u:'cancelled',cid:'one',remaining:25,reason:'FAK_REMAINDER'});
 for(const [i,p] of [[0,50],[1,51],[2,52]])s.apply({t:T+3+i,u:'fill',cid:'one',fillId:String(i),token:U,side:'BUY',price:p,size:25,fee:0});
 s.apply({t:T+4000,u:'timer'});assert.equal(s.unresolved,null);assert.equal(s.reserve.size,0);close(s.cost.get(C)!,38.25);
});
// Fixed historical actions from original machine, not candidate-generated actions, are replayed by candidate.
for(const risk of [{}, {halfSizeDdUsd:null,quarterSizeDdUsd:null,trailStopUsd:null}])test(`original-log replay ${Object.keys(risk).length?'null':'absent'} trailing keys`,()=>{
 const cfg={trader:{strategy:{name:'place-cancel',cfg:{size:10,minSecondsLeft:1}},risk:{maxSharesPerOrder:40,maxTotalUsd:100,...risk},cidPrefix:'legacy.'},priorRealizedUsd:6};
 const input:Event[]=[
 {n:1,t:T,k:'boot',v:1,cfg},{n:2,t:T+1,k:'open',c:'agara-mkt-0',url:'offline'},
 {n:3,t:T+1,k:'in',c:'agara-acct',d:JSON.stringify({op:'subscribed',channel:'account_events'})},
 {n:4,t:T+10,k:'req',id:1,m:'GET',u:'http://offline.invalid/api/v1/events/btc-5m'},
 {n:5,t:T+20,k:'res',id:1,s:200,ms:10,d:JSON.stringify({markets:[{condition_id:C,state:'ACTIVE',display:{reference_at:new Date(T).toISOString(),observe_at:new Date(T+300000).toISOString(),pyth_pro_symbol:'Crypto.BTC/USD'},outcomes:[{index:0,token_id:U},{index:1,token_id:D}]}]})},
 {n:6,t:T+600,k:'in',c:'agara-mkt-0',d:JSON.stringify({op:'update',channel:'orderbook',token_id:U,sequence:1,data:{kind:'snapshot',bids:[[49,10000]],asks:[[50,10000]],tick_size:1,price_scale:100,size_scale:100}})},
 {n:7,t:T+601,k:'req',id:2,m:'POST',u:'http://offline.invalid/order/v1/orders/signed',cid:'legacy.1',d:JSON.stringify({order_hash:'0xab'})},
 {n:8,t:T+602,k:'res',id:2,s:200,ms:1,d:JSON.stringify({order_id:'old',status:'MATCHED'})},{n:9,t:T+4602,k:'timer'}];
 const old=new OriginalTrader(),log:Event[]=[];for(const e of input){log.push(e);for(const a of old.update(e))log.push({n:0,t:e.t,k:'act',a});}
 const candidate=new CandidateTrader();const r=replay(log,candidate);assert.equal(r.mismatches,0);assert.equal(r.acts,1);
 assert.equal(candidate.inner!.halted,old.inner!.halted);close(candidate.inner!.st.reserve.get(C)!,.1);
});
