import type {LoopRunSnapshot} from "../../../../shared/httpClientLoop.ts";

type Options = {
 readRun:()=>LoopRunSnapshot|null;
 current:()=>Promise<LoopRunSnapshot|null>;
 getRun:(id:string)=>Promise<LoopRunSnapshot>;
 applyRun:(run:LoopRunSnapshot|null)=>void;
 onError:(error:unknown|null)=>void;
 expanded?:()=>boolean;
 schedule?:(callback:()=>void,delay:number)=>(()=>void);
};
const active=(run:LoopRunSnapshot|null)=>run?.state==="running"||run?.state==="stopping";
const progress=(run:LoopRunSnapshot)=>run.state==="running"?0:run.state==="stopping"?1:2;

/** The server owns execution. Hidden pages pause reads, collapsed dialogs only track status. */
export function createLoopPoller(options:Options) {
 let paused=false;let failures=0;let disposed=false;let pending=false;let cancelTimer:(()=>void)|undefined;
 const schedule=options.schedule??((callback,delay)=>{const timer=setTimeout(callback,delay);return()=>clearTimeout(timer);});
 const refresh=async()=>{
  if(disposed||paused||pending)return;
  cancelTimer?.();cancelTimer=undefined;pending=true;
  const known=options.readRun();
  try{
   const next=known&&active(known)?await options.getRun(known.id):await options.current();
   if(disposed)return;
   // An initial lookup must not overwrite a run started while it was in flight.
   const latest=options.readRun();
   if(known?.id!==latest?.id&&next?.id!==latest?.id)return;
   if(latest&&next&&latest.id===next.id&&progress(next)<progress(latest))return;
   failures=0;options.applyRun(next);options.onError(null);
  }catch(error){if(!disposed){failures=Math.min(3,failures+1);options.onError(error);}}
  finally{
   pending=false;
   if(!disposed&&!paused&&active(options.readRun())){
    const interval=options.expanded?.()===false?3000:1000;
    cancelTimer=schedule(()=>{void refresh();},interval*2**failures);
   }
  }
 };
 const pause=()=>{paused=true;cancelTimer?.();cancelTimer=undefined;};
 const resume=()=>{paused=false;return refresh();};
 return {refresh,pause,resume,dispose:()=>{disposed=true;cancelTimer?.();cancelTimer=undefined;}};
}
