import {hasJsonVariables, jsonVariableKeys, replaceJsonVariableKeys} from "../../../shared/httpClientLoopValues.ts";
import * as h from "../core/utils/httpClientStore.ts";
import {resolveRequestInherit} from "../core/utils/httpClientInherit.ts";
import {requireVaultUnlocked} from "../core/utils/vaultService.ts";
import {prepare,finish} from "./http.js";
const pending=new Map();
export function resume({id,output}){
    const fn=pending.get(id);
    pending.delete(id);
    fn?.(output);
}
function schedule(callback,ms,raw=""){
    const id=host.uuid();
    if(!host.schedule(id,raw,ms))throw Error("后台任务数量超限");
    pending.set(id,callback);
    return id;
}
export function installJobGlobals(){
    globalThis.setTimeout=schedule;
    globalThis.clearTimeout=id=>{if(pending.delete(id))host.schedule(id,"",-1);};
    globalThis.setImmediate=fn=>schedule(fn,0);
    globalThis.AbortController=class {
        constructor(){
            const callbacks=new Set();
            this.signal={aborted:false,addEventListener:(type,fn)=>callbacks.add(fn),removeEventListener:(type,fn)=>callbacks.delete(fn)};
            this.abort=()=>{this.signal.aborted=true;for(const fn of callbacks)fn();callbacks.clear();};
        }
    };
    globalThis.AbortSignal.any=signals=>signals[0];
}
export function inputFromSaved(id,caseId,environmentId){
    const req=h.getRequest(id);
    const item=caseId?h.getRequestCase(caseId):null;
    if(item&&item.requestId!==id)throw Error("用例不属于该请求");
    return {...req,...item,...resolveRequestInherit(id,caseId),id:undefined,requestId:id,caseId,environmentId,
        collectionId:req.collectionId,method:req.method,url:req.url,assertions:[...req.assertions,...(item?.assertions??[])]};
}
export async function sendHttp(input){
    requireVaultUnlocked();
    const {signal,runtimeVars,runtimeTempKeys,onPrepared,files,loadContext,...request}=input;
    const {data}=prepare({id:input.requestId,caseId:input.caseId,environmentId:input.environmentId},false);
    if(loadContext){
        data.setupOnly=loadContext.setupOnly;
        data.cookies=loadContext.cookies.snapshot();
    }
    data.runtimeVars=runtimeVars;
    data.tempKeys=[...(runtimeTempKeys??[])];
    data.jsonKeys=runtimeVars ? jsonVariableKeys(runtimeVars) : [];
    onPrepared?.();
    const output=await new Promise((resolve,reject)=>{
        const id=schedule(value=>{signal?.removeEventListener("abort",abort);resolve(value);},0,JSON.stringify({input:request,data,uploads:files}));
        function abort(){clearTimeout(id);reject(Error("已终止"));}
        signal?.addEventListener("abort",abort);
    });
    if(output.error)throw Error(output.error);
    if(input.mcp){
        requireVaultUnlocked();
        output.result.mcpReadable=true;
        return finish({id:input.requestId,caseId:input.caseId,environmentId:input.environmentId},output);
    }
    if(loadContext){
        for(const entry of output.cookies??[])loadContext.cookies.store(entry.url,entry.values);
        loadContext.envWrites=output.envWrites;
        loadContext.collectionWrites=output.collectionWrites;
    }
    Object.assign(runtimeVars,output.runtimeVars);
    if(hasJsonVariables(runtimeVars) && output.jsonKeys)replaceJsonVariableKeys(runtimeVars,output.jsonKeys);
    for(const key of output.tempKeys)runtimeTempKeys.add(key);
    return output.result;
}
// The HTTP engine substitutes script.js for this entry point at bundle time.
/** @returns {Promise<import("../core/utils/httpClientTypes.js").ScriptResult>} */
export function runHttpScript(_kind, _code, _context, _sendRequest){throw Error("脚本只能在隔离环境中执行");}
