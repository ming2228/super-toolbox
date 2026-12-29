import {test} from "node:test";
import assert from "node:assert/strict";
import {createLoopPoller} from "./LoopPolling.ts";
import type {LoopRunSnapshot} from "../../../../shared/httpClientLoop.ts";

const snapshot = (state: LoopRunSnapshot["state"], id = "run") => ({id, state}) as LoopRunSnapshot;
function fixture() {
 let known:LoopRunSnapshot|null=null;
 let current:LoopRunSnapshot|null=null;
 let failure:Error|null=null;
 let lookups=0; let updates=0; let error:unknown=null;
 const timers=new Set<()=>void>();
 const poller=createLoopPoller({
  readRun:()=>known,
  current:async()=>{lookups++;if(failure)throw failure;return current;},
  getRun:async()=>{lookups++;if(failure)throw failure;return current!;},
  applyRun:next=>{known=next;updates++;},
  onError:next=>{error=next;},
  schedule:callback=>{timers.add(callback);return()=>{timers.delete(callback);};}
 });
 return {poller,timers,get known(){return known;},set known(v){known=v;},set current(v){current=v;},set failure(v){failure=v;},get lookups(){return lookups;},get updates(){return updates;},get error(){return error;}};
}
test("idle and terminal lookups stop scheduling, and reopening performs one fresh lookup",async()=>{
 for(const state of [null,"finished","error","stopped"] as const){
  const f=fixture();f.current=state?snapshot(state):null;
  await f.poller.refresh();assert.equal(f.lookups,1);assert.equal(f.timers.size,0);
  await f.poller.refresh();assert.equal(f.lookups,2);assert.equal(f.timers.size,0);
  f.poller.dispose();
 }
});
test("active runs keep polling when collapsed and stop on the terminal response",async()=>{
 for(const state of ["running","stopping"] as const){
  const f=fixture();f.current=snapshot(state);await f.poller.refresh();assert.equal(f.timers.size,1);
  // Visibility is deliberately independent of this controller's lifetime.
  f.current=snapshot("finished");await f.poller.refresh();assert.equal(f.timers.size,0);assert.equal(f.known?.state,"finished");
 }
});
test("starting after an idle lookup resumes polling and transient active errors remain retryable",async()=>{
 const f=fixture();await f.poller.refresh();assert.equal(f.timers.size,0);
 f.known=snapshot("running");f.current=f.known;await f.poller.refresh();assert.equal(f.timers.size,1);
 f.failure=new Error("offline");await f.poller.refresh();assert.equal(f.timers.size,1);assert.ok(f.error);
 f.failure=null;f.current=snapshot("finished");await f.poller.refresh();assert.equal(f.timers.size,0);assert.equal(f.error,null);
});
test("dispose cancels timers and late lookups, and a new run rejects an old null lookup",async()=>{
 let known:LoopRunSnapshot|null=null;let resolve!:(run:LoopRunSnapshot|null)=>void;let updates=0;
 const timers=new Set<()=>void>();
 const poller=createLoopPoller({readRun:()=>known,current:()=>new Promise(r=>{resolve=r;}),getRun:async()=>known!,applyRun:next=>{known=next;updates++;},onError:()=>{},schedule:callback=>{timers.add(callback);return()=>{timers.delete(callback);};}});
 const pending=poller.refresh();known=snapshot("running","new");resolve(null);await pending;
 assert.equal(known?.id,"new");assert.equal(updates,0);assert.equal(timers.size,1);
 poller.dispose();assert.equal(timers.size,0);await poller.refresh();assert.equal(updates,0);
 const f=fixture();f.current=snapshot("running");await f.poller.refresh();f.poller.dispose();assert.equal(f.timers.size,0);
});
test("an old running response cannot resurrect a stopped run",async()=>{
 let known:LoopRunSnapshot|null=snapshot("running");let resolve!:(run:LoopRunSnapshot)=>void;let updates=0;
 const timers=new Set<()=>void>();
 const poller=createLoopPoller({readRun:()=>known,current:async()=>null,getRun:()=>new Promise(r=>{resolve=r;}),applyRun:next=>{known=next;updates++;},onError:()=>{},schedule:callback=>{timers.add(callback);return()=>{timers.delete(callback);};}});
 const pending=poller.refresh();known=snapshot("stopped");resolve(snapshot("running"));await pending;
 assert.equal(known?.state,"stopped");assert.equal(updates,0);assert.equal(timers.size,0);
 poller.dispose();
});
test("scheduled refreshes run once and disposal ignores in-flight results",async()=>{
 const f=fixture();f.current=snapshot("running");await f.poller.refresh();
 const tick=[...f.timers][0];f.timers.delete(tick);f.current=snapshot("finished");tick();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(f.lookups,2);assert.equal(f.known?.state,"finished");assert.equal(f.timers.size,0);
 let resolve!:(run:LoopRunSnapshot|null)=>void;let updates=0;
 const poller=createLoopPoller({readRun:()=>null,current:()=>new Promise(r=>{resolve=r;}),getRun:async()=>snapshot("running"),applyRun:()=>{updates++;},onError:()=>{}});
 const pending=poller.refresh();poller.dispose();resolve(snapshot("running"));await pending;assert.equal(updates,0);
});
test("collapsed status backs off, hidden pages pause, and resume immediately reconciles",async()=>{
 const delays:number[]=[];
 let expanded=false,fail=false,reads=0,cancelled=0;
 const run=snapshot("running");
 const poller=createLoopPoller({readRun:()=>run,current:async()=>run,
  getRun:async()=>{reads++;if(fail)throw Error("offline");return run;},
  applyRun:()=>{},onError:()=>{},expanded:()=>expanded,
  schedule:(_,delay)=>{delays.push(delay);return()=>{cancelled++;};}});
 await poller.refresh();assert.deepEqual(delays,[3000]);
 poller.pause();await poller.refresh();assert.equal(reads,1);assert.equal(cancelled,1);
 expanded=true;fail=true;await poller.resume();await poller.refresh();
 fail=false;await poller.refresh();
 assert.deepEqual(delays,[3000,2000,4000,1000]);assert.equal(reads,4);
 poller.dispose();
});
