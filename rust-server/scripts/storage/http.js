import {maxLoopConcurrency} from "./native.js";
import {storage,addresses,blocked} from "./httpVersions.js";
import {prepareShared,shared,checkSend} from "./httpCollab.js";
import {readIterationGaps} from "../core/utils/httpClientLoopResults.ts";
import * as runs from "../core/utils/httpClientLoopEngine.ts";
import {getVaultDb} from "../core/utils/vaultDb.ts";
import * as io from "../core/utils/httpClientIo.ts";
import * as h from "../core/utils/httpClientStore.ts";
import {environmentRoute,prepareEnvironment,finishEnvironment} from "./httpEnvironments.js";
import * as loop from "../core/utils/httpClientLoopStore.ts";
import {fail} from "./main.js";

// Extracted credentials are personal and never become part of a release.
function collectionVars(id,clear=[]){
    const rows=h.listCollectionVars(id),store=storage(),key="collectionVars:"+id;
    const writes=store.read(key,{});
    for(const name of clear)delete writes[name];
    if(clear.length)store.save(key,writes);
    const merged=new Map(rows.map(row=>[row.key,row]));
    for(const [key,value] of Object.entries(writes))merged.set(key,{key,value,isSecret:true,hasValue:!!value});
    return [...merged.values()];
}

export async function http(method,parts,b,q,files,req){
    const [type,id,section,key]=parts;
    if(type==="environments"||type==="envVarMatrix"){
        const store=storage();
        return store.db.transaction(()=>environmentRoute(store,req,parts))();
    }
    if(type==="loop"){
        if(method==="POST"&&id==="start"){
            const {config}=b;
            return runs.startLoop(config,files);
        }
        if(method==="GET"&&id==="current")return runs.currentLoop(q.requestId,q.caseId);
        if(id==="runs"){
            if(method==="POST"&&key==="stop")return runs.stopLoop(section);
            if(method==="GET"&&!key)return runs.getLoopRun(section);
            if(method==="GET"&&key==="results"){
                if(parts[4])return runs.getLoopResult(section,Number(parts[4]),q.bodyOnly==="1");
                if(q.iterations==="1"){
                    const {resultCount:total}=runs.getLoopRun(section);
                    return {runId:section,total,gaps:readIterationGaps(section,total)};
                }
                return runs.getLoopResults(section,Number(q.page??1),Number(q.pageSize??20));
            }
        }
    }
    if(method==="POST"&&type==="export"){
        if(b.confirmPassword!==undefined&&b.password!==b.confirmPassword)fail("两次密码不一致");
        return {base64:await io.exportHttpClientZip({collectionIds:[],environmentIds:[],...b})};
    }
    if(method==="POST"&&type==="import"){
        switch(parts.slice(1).join("/")){
            case "preview":return io.previewHttpClientZip(b.base64,b.password??"",b.platform);
            case "commit":return io.importHttpClientZip(b.base64,b.password??"",b.decisions??[],b.platform);
            case "fromUrl/preview":return io.previewFromUrl(b.url,{username:b.username,password:b.password});
            case "fromUrl/commit":return io.importFromUrl(b.url,b.decisions??[],{username:b.username,password:b.password});
        }
    }
    const route=method+" "+parts.map((v,i)=>i===1&&type!=="loop"&&type!=="logs"&&v!=="active"?":id":i===3?":key":v).join("/");
    switch(route){
        case "POST collections/:id/refreshSwagger":return io.refreshFromUrl(id);
        case "GET collections/:id/swaggerOrphans":return io.previewSwaggerPrune(id);
        case "POST collections/:id/pruneSwagger":return io.pruneSwaggerOrphans(id);
        case "GET collections":return h.listCollections();
        case "POST collections":return h.updateCollection(h.createCollection(b.name).id,b);
        case "PATCH collections/:id":
            if(b.mockEnabled!==undefined)await h.setCollectionMock(id,b.mockEnabled,b.mockPort);
            if(b.swaggerSourceUrl!==undefined||b.swaggerBasicUsername!==undefined||b.swaggerBasicPassword!==undefined){
                const col=h.getCollection(id);
                if(!col.swaggerSourceUrl)fail("该合集不是 Spring Boot Swagger 导入");
                if(b.swaggerSourceUrl!==undefined)h.setCollectionSwaggerSourceUrl(id,io.normalizeSwaggerOrigin(b.swaggerSourceUrl));
                if(b.swaggerBasicUsername!==undefined||b.swaggerBasicPassword!==undefined)h.setCollectionSwaggerBasicAuth(id,b.swaggerBasicUsername??col.swaggerBasicUsername??"",b.swaggerBasicPassword??col.swaggerBasicPassword??"");
            }
            return h.updateCollection(id,b);
        case "DELETE collections/:id":return h.deleteCollection(id);
        case "GET collections/:id/tree":return {folders:h.listFolders(id),requests:h.listRequestSummaries(id)};
        case "POST folders":return h.createFolder(b);
        case "PATCH folders/:id":return h.updateFolder(id,b);
        case "DELETE folders/:id":return h.deleteFolder(id);
        case "POST requests":return h.createRequest(b);
        case "GET requests/:id":return h.getRequest(id);
        case "PUT requests/:id":return h.updateRequest(id,b);
        case "DELETE requests/:id":return h.deleteRequest(id);
        case "POST requests/:id/cases":return h.createRequestCase({...b,requestId:id});
        case "GET cases/:id":return h.getRequestCase(id);
        case "PUT cases/:id":return h.updateRequestCase(id,b);
        case "DELETE cases/:id":return h.deleteRequestCase(id);
        case "GET collections/:id/vars":return collectionVars(id);
        case "PUT collections/:id/vars":
            for(const row of b)h.putCollectionVar({...row,collectionId:id,isSecret:true});
            return collectionVars(id,b.map(r=>r.key.trim()));
        case "DELETE collections/:id/vars/:key":h.deleteCollectionVar(id,key);return collectionVars(id,[key]);
        case "GET logs":return h.listSendLogs();
        case "GET logs/latest":return h.getLatestSendResponse(q.requestId,q.caseId??null);
        case "GET loop/limits":return {maxConcurrency:maxLoopConcurrency()};
        case "GET loop/config":return loop.getLoopConfig();
        case "PUT loop/config":return loop.saveLoopConfig(loop.validateLoopConfig(b));
        default:fail("此 HTTP 操作尚未迁移",501);
    }
}
const vars=rows=>Object.fromEntries(rows.map(r=>[r.key,h.decryptStoredVar(r)]));
export function prepare(input,save=true,req,standaloneLoop=false){
    const {id,caseId,environmentId,...patch}=input;
    const data={collections:{},folders:{},requests:{},cases:{},vars:{},defaults:h.readEnvVarDefaults()};
    if(environmentId)prepareEnvironment(data,environmentId,req);
    if(shared(id)){
        const job=prepareShared(req,input,data);
        const cid=job.data.requests[id]?.collectionId;
        if(!shared(cid))fail("共享请求缺少所属合集");
        const writes=storage().read("collectionVars:"+cid,{});
        job.data.vars[cid]={...job.data.vars[cid],...writes};
        return job;
    }
    let denied;
    try {
        denied=checkSend(input)??[];
    } catch(e) {
        if(e.statusCode===404)fail("请求不存在");
        throw e;
    }
    data.blocked=denied;
    if(id){
        if(caseId){
            if(h.getRequestCase(caseId).requestId!==id)fail("用例不属于该请求");
            if(save)h.updateRequestCase(caseId,patch);
        }else {
            if(save)h.updateRequest(id,patch);
        }
        const col=h.getRequest(id).collectionId;
        data.vars[col]=Object.fromEntries(collectionVars(col).map(r=>[r.key,r.value]));
        // Inheritance is frozen by startLoop. Keep access checks, cookies and masks live.
        if(standaloneLoop)return {input,data};
        const {headers,preOps,postOps,name}=h.getCollection(col);
        data.collections[col]={id:col,name,headers,preOps,postOps};
        for(const folder of h.listFolders(col))data.folders[folder.id]=folder;
        for(const r of h.listRequestSummaries(col)){
            if(denied.includes(addresses(r.url)))continue;
            data.requests[r.id]=h.getRequest(r.id);
            for(const item of r.cases)data.cases[item.id]=h.getRequestCase(item.id);
        }
    }
    return {input,data};
}
export function finish(input,output){
    const {id,caseId,environmentId}=input;
    const {result,envWrites,collectionWrites}=output;
    const collectionId=id&&!shared(id)?h.getRequest(id).collectionId:input.collectionId;
    if(environmentId)finishEnvironment(environmentId,envWrites,output.cookies);
    if(id&&collectionId&&Object.keys(collectionWrites).length){
        const store=storage(), key="collectionVars:"+collectionId;
        store.save(key,{...store.read(key,{}),...collectionWrites});
    }
    const {method,url}=result.actualRequest;
    // Do not persist expanded credentials or request bodies in the plaintext log summary.
    h.appendSendLog({method,url,status:result.status,durationMs:result.durationMs,snapshot:null,
        source:id?{requestId:id,caseId:caseId??null,response:result}:undefined});
    return result;
}

export function mock({id,method,url}){
    const env=h.getActiveEnvironmentId();
    const values=env?{...vars(h.readCollectionVarRecords(id)),...vars(h.readEnvVarRecords(env))}:{};
    const rows=getVaultDb().prepare("SELECT method,url,example_status,example_headers,example_body FROM http_request WHERE collection_id=? ORDER BY id").all(id);
    const denied=blocked(storage(),id);
    for(const row of rows){
        if(denied.includes(addresses(row.url)))continue;
        if(row.method.toUpperCase()!==method)continue;
        const resolved=row.url.replace(/\{\{\s*([^{}]+?)\s*\}\}/g,(match,key)=>values[key]??match);
        let path;
        try{path=new URL(resolved).pathname;}catch{path=resolved.slice(Math.max(0,resolved.indexOf("/"))).split("?")[0];}
        if(path===url)return {status:row.example_status??200,headers:JSON.parse(row.example_headers||"{}"),body:row.example_body??""};
    }
    return {status:404,body:"Not Found"};
}
