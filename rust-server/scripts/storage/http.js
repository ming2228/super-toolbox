import {storage,addresses,blocked} from "./httpVersions.js";
import {prepareShared,shared,checkSend} from "./httpCollab.js";
import * as runs from "../../../server/src/utils/httpClientLoopEngine.ts";
import {getVaultDb} from "../../../server/src/utils/vaultDb.ts";
import * as io from "../../../server/src/utils/httpClientIo.ts";
import * as h from "../../../server/src/utils/httpClientStore.ts";
import * as c from "../../../server/src/utils/httpClientCookie.ts";
import * as loop from "../../../server/src/utils/httpClientLoopStore.ts";
import {fail} from "./main.js";

export async function http(method,parts,b,q,files){
    const [type,id,section,key]=parts;
    if(type==="loop"){
        if(method==="POST"&&id==="start"){
            const {config}=b;
            const jsonKeys=[...config.variables.filter(v=>v.valueType==="json").map(v=>v.name),...config.indexRules.map(v=>v.name)];
            return runs.startLoop(config,files,{jsonKeys});
        }
        if(method==="GET"&&id==="current")return runs.currentLoop(q.requestId,q.caseId,false);
        if(id==="runs"){
            if(method==="POST"&&key==="stop")return runs.stopLoop(section,false);
            if(method==="GET"&&!key)return runs.getLoopRun(section,false);
            if(method==="GET"&&key==="results")return parts[4]?runs.getLoopResult(section,Number(parts[4])):runs.getLoopResults(section,Number(q.page??1),Number(q.pageSize??20));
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
        case "GET environments":return {environments:h.listEnvironments(),activeId:h.getActiveEnvironmentId()};
        case "POST environments":return h.createEnvironment(b.name,b.vars);
        case "PUT environments/active":h.setActiveEnvironment(b.id);return {activeId:h.getActiveEnvironmentId()};
        case "DELETE environments/:id":return h.deleteEnvironment(id);
        case "GET envVarMatrix":return h.listEnvVarMatrix();
        case "PUT envVarMatrix":return h.replaceEnvVarMatrix(b.rows);
        case "GET environments/:id/vars":return h.listEnvVars(id);
        case "GET collections/:id/vars":return h.listCollectionVars(id);
        case "PUT environments/:id/vars":
            for(const row of b)h.putEnvVar({...row,environmentId:id,isSecret:true});
            return h.listEnvVars(id);
        case "PUT collections/:id/vars":
            for(const row of b)h.putCollectionVar({...row,collectionId:id,isSecret:true});
            return h.listCollectionVars(id);
        case "DELETE environments/:id/vars/:key":h.deleteEnvVar(id,key);return h.listEnvVars(id);
        case "DELETE collections/:id/vars/:key":h.deleteCollectionVar(id,key);return h.listCollectionVars(id);
        case "GET environments/:id/cookies":return c.listCookies(id);
        case "POST environments/:id/cookies":return c.createCookie(id,b);
        case "PATCH environments/:id/cookies":
            if(b.cookieAuto!==undefined)h.setEnvironmentCookieAuto(id,b.cookieAuto);
            if(b.clear)c.clearCookies(id);
            return c.listCookies(id);
        case "PUT environments/:id/cookies/:key":
            if(!c.listCookies(id).some(x=>x.id===key))fail("Cookie 不存在",404);
            return c.updateCookie(key,b);
        case "DELETE environments/:id/cookies/:key":return c.deleteCookie(id,key);
        case "GET logs":return h.listSendLogs();
        case "GET logs/latest":return h.getLatestSendResponse(q.requestId,q.caseId??null);
        case "GET loop/config":return loop.getLoopConfig();
        case "PUT loop/config":return loop.saveLoopConfig(loop.validateLoopConfig(b));
        default:fail("此 HTTP 操作尚未迁移",501);
    }
}
const vars=rows=>Object.fromEntries(rows.map(r=>[r.key,h.decryptStoredVar(r)]));
export function prepare(input,save=true,req){
    const {id,caseId,environmentId,...patch}=input;
    const data={collections:{},folders:{},requests:{},cases:{},vars:{},defaults:h.readEnvVarDefaults()};
    if(environmentId){
        const env=h.listEnvironments().find(x=>x.id===environmentId);
        if(!env)fail("环境不存在",404);
        data.vars[environmentId]=vars(h.readEnvVarRecords(environmentId));
        if(env.cookieAuto)data.cookies=c.listCookies(environmentId);
    }
    if(shared(id))return prepareShared(req,input,data);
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
        data.vars[col]=vars(h.readCollectionVarRecords(col));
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
    const collectionId=shared(id)?null:id?h.getRequest(id).collectionId:input.collectionId;
    if(environmentId){
        for(const [key,value] of Object.entries(envWrites))h.putEnvVar({environmentId,key,value,isSecret:true});
        for(const entry of output.cookies??[])c.storeSetCookie(environmentId,entry.url,entry.values);
    }
    if(collectionId)for(const [key,value] of Object.entries(collectionWrites))h.putCollectionVar({collectionId,key,value,isSecret:true});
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
