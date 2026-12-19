import {RunMetrics,classifyMainError} from "../../../server/src/utils/httpClientLoadtestMetrics.ts";
import {validateStart,intendedVuCount} from "../../../server/src/utils/httpClientLoadtestSchedule.ts";
import {listPreOpChain,listPostOpChain} from "../../../server/src/utils/httpClientInherit.ts";
import {alignPreRun,enabledOps} from "../../../server/src/utils/httpClientLoadtestPreRun.ts";
import {getLoadtest,insertReport} from "../../../server/src/utils/httpClientLoadtestStore.ts";
import {listEnvironments} from "../../../server/src/utils/httpClientStore.ts";
import {seedLoadtestPools,materializeVars,commitScopedWrites} from "../../../server/src/utils/httpClientLoadtestPools.ts";
import {MemoryCookieJar} from "../../../server/src/utils/httpClientLoadtestContext.ts";
import {requireVaultUnlocked} from "../../../server/src/utils/vaultService.ts";
import {inputFromSaved,sendHttp} from "./jobs.js";
let current;
export function isRunning(){return !!current;}
export function requestStop(){if(current)current.stop=true;}
export function stopActiveRunFor(id){
    if(current?.test.id===id)throw Object.assign(Error("请先停止压测"),{statusCode:409});
}
export function getCurrentRun(){
    if(!current)return null;
    const {test,metrics,active}=current;
    return {...metrics.tick(Date.now(),active),running:true,loadtestId:test.id,name:test.name};
}
function ops(step,post){
    const chain=step.kind!=="ref"?[]:(post?listPostOpChain:listPreOpChain)(step.requestId,step.caseId);
    const local=post?step.postOps:step.preOps;
    const {entries:aligned}=alignPreRun(chain,local,post?step.postRun:step.preRun);
    return frequency=>enabledOps(chain,local,aligned,frequency);
}
export function startLoadtest({loadtestId,environmentId}){
    requireVaultUnlocked();
    const test=getLoadtest(loadtestId);
    const brokenRefs=[],resolved=new Map();
    for(const step of test.steps){
        if(step.kind!=="ref")continue;
        try{resolved.set(step.id,inputFromSaved(step.requestId,step.caseId,environmentId));}
        catch{brokenRefs.push(step.requestId??"");}
    }
    const check=validateStart({...test,stepCount:test.steps.length,alreadyRunning:!!current,
        brokenRefs,blankManualUrls:test.steps.some(s=>s.kind==="manual"&&!s.url.trim()),
        hasFileFormItems:test.steps.some(s=>[...s.formItems,...(resolved.get(s.id)?.formItems??[])].some(f=>f.enabled!==false&&f.kind==="file"))});
    if(!check.ok)throw Object.assign(Error(check.message),{statusCode:check.statusCode});
    const steps=test.steps.map(step=>{
        const input=resolved.get(step.id)??{...step,id:undefined,environmentId};
        return {id:step.id,input,pre:ops(step,false),post:ops(step,true)};
    });
    const state={test,metrics:new RunMetrics(steps.map(s=>s.id)),environmentName:listEnvironments().find(e=>e.id===environmentId)?.name??null,
        pools:seedLoadtestPools(environmentId,steps.map(s=>s.input.collectionId).filter(Boolean)),
        cookies:MemoryCookieJar.fromEnvironment(environmentId??null),start:Date.now(),active:0,sent:0,stop:false,steps};
    state.metrics.tick(state.start,0);
    current=state;
    const snapshot=getCurrentRun();
    setImmediate(()=>drive(state));
    return snapshot;
}
function ended(s){
    return s.stop||s.test.maxRequests!=null&&s.sent>=s.test.maxRequests||
        s.test.durationSeconds!=null&&Date.now()-s.start>=s.test.durationSeconds*1000;
}
function context(cookies){
    return {cookies,temp:{},tempKeys:new Set(),postOnce:new Set()};
}
async function executeStep(s,step,vu,frequency){
    const preOps=step.pre(frequency);
    const setupOnly=frequency!=="every-iter";
    if(setupOnly&&!preOps.length)return;
    const collectionId=step.input.collectionId??null;
    const vars=materializeVars(s.pools,collectionId,vu.temp);
    const before={...vars};
    const loadContext={cookies:vu.cookies,setupOnly};
    const postOps=[];
    if(!setupOnly){
        if(!s.postOnce.has(step.id)){
            s.postOnce.add(step.id);
            postOps.push(...step.post("once-all"));
        }
        if(!vu.postOnce.has(step.id)){
            vu.postOnce.add(step.id);
            postOps.push(...step.post("once-vu"));
        }
        postOps.push(...step.post("every-iter"));
    }
    const result=await sendHttp({...step.input,preOps,postOps,loadContext,runtimeVars:vars,runtimeTempKeys:vu.tempKeys});
    commitScopedWrites({pools:s.pools,collectionId,temp:vu.temp,before,runtime:{
        vars,tempKeys:vu.tempKeys,envKeys:new Set(Object.keys(loadContext.envWrites??{})),
        collectionKeys:new Set(Object.keys(loadContext.collectionWrites??{}))
    }});
    const failure=result.tests.find(t=>!t.passed);
    if(setupOnly && failure)throw Object.assign(Error(failure.error||"初始化断言失败"),{assertion:true});
    return result;
}
async function drive(s){
    const {test,metrics}=s;
    s.postOnce=new Set();
    // Backpressure limits simultaneous QuickJS heaps, not the number of virtual users.
    let running=0;
    const waiters=[];
    async function dispatch(step,vu,frequency){
        if(running>=24)await new Promise(resolve=>waiters.push(resolve));
        else running++;
        try{
            if(ended(s))return;
            if(frequency!=="every-iter")return await executeStep(s,step,vu,frequency);
            const start=Date.now();
            s.sent++;
            let status=0,error=null,message="";
            try{
                const result=await executeStep(s,step,vu,frequency);
                status=result.status;
                const failed=result.tests.find(t=>!t.passed);
                error=classifyMainError({status,assertionFailed:!!failed});
                if(error)message=String(result.body||failed?.error||"");
            }catch(e){
                message=String(e.message);
                error=/timeout|timed out/i.test(message)?"timeout":"connect";
                if(e.vaultLocked)s.stop=true;
            }
            const duration=Date.now()-start;
            metrics.recordMain(step.id,duration,error,status);
            if(error)metrics.pushSample({stepId:step.id,kind:error,status,durationMs:duration,message:message.slice(0,2048)});
            if(!status&&!ended(s))await new Promise(resolve=>setTimeout(resolve,50));
        }finally{
            if(waiters.length)waiters.shift()();
            else running--;
        }
    }
    async function runUser(){
        const vu=context(s.cookies.clone());
        s.active++;
        try{
            try{
                for(const step of s.steps)if(step.pre("once-vu").length)await dispatch(step,vu,"once-vu");
            }catch{metrics.recordPreError();return;}
            while(!ended(s)){
                const begin=Date.now();
                for(const step of s.steps){
                    if(ended(s))break;
                    await dispatch(step,vu,"every-iter");
                }
                metrics.recordIteration(Date.now()-begin);
            }
        }finally{s.active--;}
    }
    function persist(status){
        const snap=metrics.tick(Date.now(),0);
        insertReport({loadtestId:test.id,status,environmentName:s.environmentName,
            configSnapshot:test,summary:{...snap,running:false},series:snap.series,samples:metrics.getSamples()});
    }
    try{
        const setup=context(s.cookies);
        for(const step of s.steps){
            try{await executeStep(s,step,setup,"once-all");}
            catch(e){
                metrics.pushSample({stepId:step.id,kind:e.assertion?"assertion":"connect",status:0,durationMs:0,message:String(e.message).slice(0,2048)});
                persist("setup_failed");
                return;
            }
        }
        s.start=Date.now();
        const users=[];
        while(!ended(s)&&users.length<test.vuTarget){
            const target=intendedVuCount({...test,elapsedMs:Date.now()-s.start});
            while(!ended(s)&&users.length<target){
                users.push(runUser());
                if(users.length%64===0)await new Promise(resolve=>setTimeout(resolve,0));
            }
            if(users.length<test.vuTarget&&!ended(s))await new Promise(resolve=>setTimeout(resolve,50));
        }
        await Promise.all(users);
        persist(s.stop?"stopped":"finished");
    }finally{current=null;}
}
