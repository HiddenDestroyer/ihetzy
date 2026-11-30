// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
import test from 'node:test';
import assert from 'node:assert/strict';
import { TradingMachine } from '../../src/sm/machine.ts';

test('restored drawdown is published before candidates or decisions', () => {
  const m = new TradingMachine([], { priorRealizedUsd: 6, priorPeakUsd: 10, risk: {halfSizeDdUsd:3,quarterSizeDdUsd:5} });
  assert.equal(m.st.sizeScale,.5); assert.equal(m.sizeScale(),.5);
});
test('disabled protection retains profit high through a later loss', () => {
  const m = new TradingMachine([]);
  for(const [i,value] of [10,0].entries()) { m.st.realized.set('fixture',value); m.step({u:'timer',t:i+1}); }
  assert.equal(m.peakUsd,10); assert.equal(m.st.sizeScale,1);
});
test('terminal reserve charge refreshes factor on a non-timer update and latches uncertainty', () => {
  const m = new TradingMachine([], {risk:{halfSizeDdUsd:3,quarterSizeDdUsd:5,trailStopUsd:8}});
  m.step({t:0,u:'cycle',cond:'c',up:'u',down:'d',series:'s',sym:'Crypto.ETH/USD',refAt:0,obsAt:100});
  m.step({t:1,u:'sent',a:{type:'place',cid:'a',market:'c',token:'u',side:'BUY',size:20,price:50,tif:'FAK',tag:'fixture'}});
  m.step({t:2,u:'ack',cid:'a',oid:'oid',status:'FILLED',terminal:true});
  m.step({t:100,u:'result',cond:'c',outcome:'Down'});
  m.step({t:4000,u:'bybit',sym:'BTCUSDT',b:100,a:101});
  assert.equal(m.pnl().realized,-10);assert.equal(m.st.sizeScale,.25);
  // the unseen part is charged, and the halt latched, when the RESULT arrives (not 3 s after the terminal status):
  // a checkpoint taken in between must already carry it
  assert.equal(m.halted,'unresolved:result_before_fill:a');
});
