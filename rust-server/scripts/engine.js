import {resultRedactor} from "./httpRedact.js";
import {addresses} from "./httpAddress.js";
import {jsonVariableKeys, markJsonVariables} from "../../shared/httpClientLoopValues.ts";
import {resolveMergedVars} from "./core/utils/httpClientVars.ts";
import {runOps, runAssertions, resolveOps} from "./core/utils/httpClientOps.ts";
import {prepareScriptBody, applyScriptBody} from "./core/utils/httpClientScriptRequest.ts";
import {mockThenInterpolate} from "./core/utils/httpClientMockJs.ts";
import {resolveRequestInherit} from "./core/utils/httpClientInherit.ts";
import {init, getRequest, getRequestCase} from "./store.js";
import {pmResponse, parseHostJson} from "./script.js";

const {send, readBody} = globalThis.host;
delete globalThis.host;
const enabled = h => h.key && h.enabled !== false;
function rows(value = []) {
    return Array.isArray(value) ? value : Object.entries(value).map(([key,value]) => ({key,value}));
}
function resolve(input) {
    if (!input.id) return {bodyMode:"none",bodyText:"",...input};
    const req = getRequest(input.id);
    const c = input.caseId ? getRequestCase(input.caseId) : null;
    const saved = {...req, ...c, ...input};
    const inherited = resolveRequestInherit(input.id, input.caseId, saved.headers);
    inherited.headers.push(...saved.headers.filter(h => h.enabled === false));
    return {...saved, ...inherited, collectionId:req.collectionId, method:req.method, url:req.url,
        assertions: c ? [...req.assertions,...saved.assertions] : saved.assertions};
}
async function execute(input, data, mask) {
    init(data);
    const cookies=[];
    const root = resolve(input);
    const env = data.vars[input.environmentId] ?? {};
    const collection = data.vars[root.collectionId] ?? {};
    const vars = data.runtimeVars??resolveMergedVars(root.collectionId,input.environmentId);
    if(data.runtimeVars)markJsonVariables(vars,data.jsonKeys);
    mask.expand(vars);
    const initial = {...vars};
    const logs = [], tests = [], preRequests = [], postRequests = [];
    const tempKeys = new Set(data.tempKeys), envWrites = {}, collectionWrites = {};
    let count = 0;
    async function request(q, depth, parentPhase, ancestors = []) {
        const key = q.id && JSON.stringify([q.id,q.caseId ?? null]);
        if (key && ancestors.includes(key)) throw Error("关联请求存在循环");
        const chain = key ? [...ancestors,key] : ancestors;
        if (depth > 5 || ++count > 64) throw Error("关联请求深度或次数超限");
        const method = (q.method || "GET").toUpperCase();
        const headers = rows(q.headers ?? q.header);
        const runtime = {
            method, url:q.url, vars, logs, tests, tempKeys, envWrites, collectionWrites,
            environmentId:input.environmentId, collectionId:q.collectionId,
            envKeys:new Set(Object.keys(env)), collectionKeys:new Set(Object.keys(collection)),
            persistVars:false, resolveBody:v => prepareScriptBody(q,v),
            headers:Object.fromEntries(headers.filter(enabled).map(h => [h.key,h.value])),
            headerItems:headers.map(h => ({key:h.key,value:h.value,disabled:h.enabled === false})),
            sendSaved:(id,caseId) => request(resolve({id,caseId}),depth+1,parentPhase || runtime.phase,chain),
            async sendRequest(arg) {
                if (typeof arg === "string") arg = {requestId:arg};
                if (arg.requestId) return pmResponse(await runtime.sendSaved(arg.requestId,arg.caseId));
                if (!arg.url) throw Error("pm.sendRequest 缺少 url");
                return pmResponse(await request({
                    method:arg.method,url:arg.url,headers:arg.headers ?? arg.header,
                    bodyMode:arg.bodyMode || (arg.body == null ? "none" : "raw"),bodyText:String(arg.body ?? "")
                },depth+1,parentPhase || runtime.phase,chain));
            }
        };
        await runOps(resolveOps(q.preOps,q.preScript),runtime);
        mask.expand(vars);
        if(!depth && data.setupOnly)return {status:0};
        const render = text => mockThenInterpolate(String(text ?? ""),vars);
        const url = render(runtime.url).replace(/\{([^{}]+)\}/g, (_,key) => {
            const row = q.path?.find(p => p.key === key.trim());
            if (!row?.value) throw Error("路径参数未填写 " + key);
            return encodeURIComponent(render(row.value));
        });
        if(data.blocked?.length){
            const target=addresses(url);
            if(target&&data.blocked.some(a=>a===target||addresses(String(a).replace(/\{\{\s*([^{}]+?)\s*\}\}/g,(m,k)=>vars[k]??m))===target))
                throw Error("该接口已下架，无法使用");
        }
        runtime.body = method === "HEAD" ? {mode:"none"} : runtime.body ?? prepareScriptBody(q,vars);
        const {bodyMode,bodyText,formItems} = applyScriptBody(q,runtime.body);
        // Only the top-level, unmasked response can bypass the script bridge.
        // Nested responses must remain available to pm.sendRequest and logs.
        const deferred=!depth && !data.maskedValues?.length && !!readBody;
        const result = JSON.parse(await send(JSON.stringify({
            cookies:data.cookies,url,method,bodyMode,bodyText,formItems,timeoutMs:q.timeoutMs ?? input.timeoutMs,
            headers:Object.fromEntries(Object.entries(runtime.headers).map(([k,v]) => [render(k),render(v)])),
            query:(q.query ?? []).filter(enabled).map(p => [render(p.key),render(p.value)]),
            authMode:q.authMode,auth:Object.fromEntries(Object.entries(q.auth ?? {}).map(([k,v]) => [k,render(v)]))
        }),deferred));
        if (result.error) throw Error(result.error);
        if(deferred){
            let text;
            Object.defineProperty(result,"body",{configurable:true,enumerable:true,get:()=>text??=readBody()});
        }
        if(data.cookies && result.setCookies?.length)cookies.push({url:result.cookieUrl,values:result.setCookies});
        delete result.setCookies;
        delete result.cookieUrl;
        if (depth) (parentPhase === "post" ? postRequests : preRequests).push(result);
        runtime.url = result.actualRequest.url;
        runtime.lastResponse = result;
        try {
            await runOps(resolveOps(q.postOps,q.postScript),runtime,result);
            if (!runtime.stopAll) await runAssertions(q.assertions ?? [],runtime,result);
        } catch(e) {
            if (/循环|深度|判断块/.test(e.message)) throw e;
            logs.push(String(e.message));
        }
        if(deferred)delete result.body;
        return result;
    }
    const result = await request(root,0,null);
    for (const k of Object.keys(env)) {
        if (!(k in collection) && !tempKeys.has(k) && initial[k] !== vars[k]) envWrites[k] = vars[k];
    }
    // The scheduler already owns the input strings. Only send back mutations.
    const runtimeVars = data.runtimeVars
        ? Object.fromEntries(Object.entries(vars).filter(([key,value])=>initial[key]!==value))
        : undefined;
    return {runtimeVars,jsonKeys:data.runtimeVars ? jsonVariableKeys(vars) : undefined,tempKeys:[...tempKeys],cookies,result:mask.redact({...result,logs,tests,preRequests,postRequests}),envWrites,collectionWrites};
}
globalThis.execute = async raw => {
    let mask;
    try {
        delete globalThis.execute;
        const {input,data} = parseHostJson(raw);
        mask = resultRedactor(data.maskedValues);
        return JSON.stringify(await execute(input,data,mask));
    } catch(e) {return JSON.stringify({error:mask ? mask.redact(String(e.message || e)) : "请求数据无效"});}
};
