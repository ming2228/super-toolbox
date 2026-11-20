import type {LoopRunSnapshot} from "../../../../shared/httpClientLoop.ts";

type Options = {
 readRun:()=>LoopRunSnapshot|null;
 current:()=>Promise<LoopRunSnapshot|null>;
 getRun:(id:string)=>Promise<LoopRunSnapshot>;
 applyRun:(run:LoopRunSnapshot|null)=>void;
 onError:(error:unknown|null)=>void;
 schedule?:(callback:()=>void)=>(()=>void);
};
const active=(run:LoopRunSnapshot|null)=>run?.state==="running"||run?.state==="stopping";
const progress=(run:LoopRunSnapshot)=>run.state==="running"?0:run.state==="stopping"?1:2;

/** Visibility does not own execution: only active task state owns a repeating timer. */
export function createLoopPoller(options:Options) {
 let disposed=false;let pending=false;let cancelTimer:(()=>void)|undefined;
 const schedule=options.schedule??(callback=>{const timer=setTimeout(callback,1000);return()=>clearTimeout(timer);});
 const refresh=async()=>{
  if(disposed||pending)return;
  cancelTimer?.();cancelTimer=undefined;pending=true;
  const known=options.readRun();
  try{
   const next=known&&active(known)?await options.getRun(known.id):await options.current();
   if(disposed)return;
   // An initial lookup must not overwrite a run started while it was in flight.
   const latest=options.readRun();
   if(known?.id!==latest?.id&&next?.id!==latest?.id)return;
   if(latest&&next&&latest.id===next.id&&progress(next)<progress(latest))return;
   options.applyRun(next);options.onError(null);
  }catch(error){if(!disposed)options.onError(error);}
  finally{
   pending=false;
   if(!disposed&&active(options.readRun()))cancelTimer=schedule(()=>{void refresh();});
  }
 };
 return {refresh,dispose:()=>{disposed=true;cancelTimer?.();cancelTimer=undefined;}};
}
