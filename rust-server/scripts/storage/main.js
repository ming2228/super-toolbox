import {listTools} from "./mcpTools.js";
globalThis.describeTools = listTools;
import {exportLayout} from "./exportLayout.js";
import {storage} from "./httpVersions.js";
import {beforeHttp,publicCall} from "./httpCollab.js";
import {installShares,shareResources,appendShares} from "./shares.js";
import {setConnectionShares} from "../core/utils/connectionShares.ts";
import {mcpKeyFromAuthorization,listMcpKeys} from "../core/utils/mcpSettingsStore.ts";
import {normalizeStaticSitePlan,resolveStaticSiteHeaders} from "../../../shared/cosStaticSite.ts";
import {createCosAccount,deleteCosAccount,getCosAccountSecrets,listCosAccounts,updateCosAccount} from "../core/utils/cosAccountStore.ts";
import {getImageConvertConfig,saveImageConvertConfig,normalizeImageConvertConfig} from "../core/utils/imageConvertConfig.ts";
import {editor,expireSessions,invalidateDdl,sessionReference,sessionDefinition} from "./workbench.js";
import {assertReadOnlySql,readOnlyStatement,usesSessionVariables,containsIndirectSource} from "../core/utils/mysqlWorkbench.js";
import {quickSqlRoutes} from "../core/routes/quickSql.ts";
import {dbMigrateRoutes} from "../core/routes/dbMigrate.ts";
import {gitRoutes} from "../core/routes/git.ts";
import {mysqlConnRoutes} from "../core/routes/mysqlConn.ts";
import {progress} from "./progress.js";
import {registerHttpClientLoadtestRoutes} from "../core/routes/httpClientLoadtest.ts";
import {useDocs,installNativeGlobals} from "./native.js";
import {dataShareRoutes} from "../core/routes/dataShare.ts";
import {formatRoutes} from "../core/routes/format.ts";
import {codeConvertRoutes} from "../core/routes/codeConvert.ts";
import {resume,installJobGlobals} from "./jobs.js";
import {releaseRedis} from "./redis.js";
import {redisRoutes} from "../core/routes/redis.ts";
import {MysqlQueryBatch} from "../core/utils/mysqlQueryBatch.ts";
import {mysqlWritePlan} from "../core/utils/mysqlWritePlan.ts";
import {mcp} from "./mcp.js";
import {parseRedisOverview,parseDatabasesConfig} from "../core/utils/redisInfoParse.ts";
import {ensureVaultDb} from "../core/utils/vaultDb.ts";
import {jsonEditorRoutes} from "../core/routes/jsonEditor.ts";
import {vaultRoutes} from "../core/routes/vault.ts";
import {mindMapRoutes} from "../core/routes/mindMap.ts";
import {mcpSettingsRoutes} from "../core/routes/mcpSettings.ts";
import {requireVaultUnlocked} from "../core/utils/vaultService.ts";
import {http,prepare,finish,mock} from "./http.js";
import {tools,credentials} from "./tools.js";

import {initializeWorkspace} from "./workspace.js";

installNativeGlobals();
installJobGlobals();

let workspace=false;
const routes=[];
async function register(prefix,install,options={}){
    const hooks=[];
    const app={
        addHook(name,fn){if(name==="onRequest") hooks.push(fn);},
        setErrorHandler(fn){this.handleError=fn;}
    };
    for(const method of ["GET","PUT","POST","DELETE","PATCH"]){
        app[method.toLowerCase()]=(path,...handlers)=>{
            const pattern=(prefix+path).replace(/\/$/,"").split("/");
            routes.push({method,pattern,hooks,handler:handlers.at(-1),app});
        };
    }
    await install(app,{desktop:true,...options});
}
globalThis.initialize=async(gitWorker=false,redisWorker=false,schemaReady=false)=>{
    // The primary worker completed migrations before creating auxiliary workers.
    ensureVaultDb(schemaReady || gitWorker || redisWorker);
    workspace=initializeWorkspace(schemaReady);
    if(redisWorker)return register("redis",redisRoutes);
    if(gitWorker)return register("git",gitRoutes);
    await register("mysqlConn",mysqlConnRoutes);
    await register("dbMigrate",dbMigrateRoutes);
    await register("quickSql",quickSqlRoutes);
    await register("git",gitRoutes);
    await register("dataShare",dataShareRoutes,{
        onOverwrite(req,kind,id){
            if(kind==="mysql")invalidateDdl(id);
            (req.overwritten??=[]).push({kind,id});
        }
    });
    await register("json",formatRoutes);
    await register("codeConvert",codeConvertRoutes);
    await register("httpClient",registerHttpClientLoadtestRoutes);
    await register("redis",redisRoutes);
    await register("vault",vaultRoutes);
    await register("jsonEditor",jsonEditorRoutes);
    await register("mindMap",mindMapRoutes);
    await register("mcpSettings",mcpSettingsRoutes);
};
const ok=result=>({code:200,message:"success",success:true,result:result??null});
export function fail(message,statusCode=400){throw Object.assign(Error(message),{statusCode});}
// QuickJS has no Web TextEncoder. The patch generator quotes UTF-8 file names byte by byte.
globalThis.TextEncoder ??= class {
    encode(text = "") {
        const bytes = encodeURIComponent(text).replace(/%([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
        return Uint8Array.from(bytes, ch => ch.charCodeAt(0));
    }
};
const waiting=new Map();
async function dispatch(req){
    const {method,path,body,headers}=req;
    if(path?.replace(/\/$/,"")==="dataShare/commit"&&body?.decisions?.some?.(d=>d.kind==="http"&&d.action!=="skip")){
        const store=storage();
        if(Object.values(store.read("index",{})).some(v=>v.name)||Object.keys(store.read("trash",{})).length)
            fail("当前 HTTP 工作区存在已发布或回收站资源，不能整体覆盖，请先备份并使用独立工作区");
    }
    if(req.op==="httpPublic")return ok(publicCall(req));
    if(req.op==="shareResources")return ok(shareResources(body));
    if(req.op==="sessionReference")return ok(sessionReference(body));
    if(req.op==="sessionDefinition")return ok(sessionDefinition(body));
    if(req.op==="editorFallback")return ok(await editor(req.id,req.action,body));
    if(req.op==="resume"){resume(req);await Promise.resolve();return ok(null);}
    if(req.op==="site"){
        const plan=normalizeStaticSitePlan(body);
        for(const file of plan.files)file.headers=resolveStaticSiteHeaders(plan.headers,file.headers);
        return ok(plan);
    }
    if(req.op==="cos")return ok(getCosAccountSecrets(body.connectionId));
    if(req.op==="convert")return ok(normalizeImageConvertConfig(body));
    if(path==="tencentCos/connections"&&method==="GET")return ok(listCosAccounts());
    if(path==="tencentCos/connections"&&method==="POST")return ok(createCosAccount(body));
    if(path?.startsWith("tencentCos/connections/")){
        const id=path.split("/")[2];
        if(method==="PUT")return ok(updateCosAccount(id,body));
        if(method==="DELETE")return ok(deleteCosAccount(id));
    }
    if(path==="tencentCos/imageConvertConfig"&&method==="GET")return ok(getImageConvertConfig());
    if(path==="tencentCos/imageConvertConfig"&&method==="PUT")return ok(saveImageConvertConfig(body));
    if(req.op==="mock")return ok(mock(req));
    if(req.op==="mcpPoll"){
        const value=waiting.get(req.id);
        if(value){
            waiting.delete(req.id);
            const key=mcpKeyFromAuthorization(req.authorization);
            if(!key)return ok({status:401});
            if(value.result?.result && !key.permissions.includes("http.execute"))return ok({status:403});
        }
        return ok(value);
    }
    if(req.op==="mcp"&&body?.method==="tools/call"&&body.params?.name==="http_send_saved"){
        const id=host.uuid();
        const done=value=>{
            waiting.set(id,value);
            while(waiting.size>32)waiting.delete(waiting.keys().next().value);
        };
        mcp(req).then(result=>done({result}),e=>done({status:e.statusCode??400}));
        return ok({pending:id});
    }
    if(req.op==="mcp"){
        const git = req.gitReady ? input => dispatch({...input,gitAdmin:req.gitAdmin,localRoot:false,headers:{}}) : undefined;
        return ok(await mcp(req,git));
    }
    if(req.op==="credentials"){
        const cfg=credentials(req);
        const exporting=req.action==="export" && body?.source==="query";
        const replay=exporting || (req.action?.startsWith("query/results/") && body!=null);
        const preflight=req.action==="query/preflight";
        if(req.area==="databaseManager" && (req.action==="query" || preflight || replay)){
            if(typeof body.sql!=="string"||body.sql.length>300000)fail("SQL 长度无效");
            const batch=new MysqlQueryBatch(body.sql,{limitResults:true,includeTokens:!replay});
            const statements=[];
            for(let stmt;(stmt=batch.next());){
                if(statements.length>=200)fail("一次最多执行 200 条语句");
                // Resolve direct column references with the same MySQL grammar and
                // read-only expression policy as the original workbench.
                const ast=cfg.settings?.readOnly
                    ? assertReadOnlySql(stmt.sql,statements.length+1,stmt.originalSql)
                    : readOnlyStatement(stmt.sql);
                stmt.replayable=ast?.type==="select";
                if(!replay){
                    stmt.writePlan=mysqlWritePlan(stmt.originalSql,stmt.command,stmt.tokens,stmt.start);
                    delete stmt.tokens;
                }
                if(stmt.replayable)stmt.exportLayout=exportLayout(ast);
                stmt.localOnly=usesSessionVariables(ast);
                if(/^\s*SELECT\b/i.test(stmt.sql)){
                    const table=ast?.from?.length===1?ast.from[0]:null;
                    if(table?.table && !table.expr && !ast.groupby && !ast.distinct && !ast.with?.length &&
                        !ast._next && !ast.having && !Object.values(ast).some(containsIndirectSource) && Array.isArray(ast.columns) &&
                        ast.columns.every(c=>c.expr.type==="column_ref" && typeof c.expr.column==="string")){
                        stmt.rowSource={database:table.db,table:table.table,columns:ast.columns.map(c=>c.expr.column)};
                    }
                }
                if(stmt.sqlAtOffset){
                    if(exporting && body.limit!=null){
                        if(!Number.isSafeInteger(body.limit)||body.limit<1)fail("导出行数无效");
                        stmt.exportSql=stmt.sqlAtOffset(0,body.limit);
                    }
                    const a=stmt.sqlAtOffset(1),b=stmt.sqlAtOffset(2);
                    let i=0;
                    while(i<a.length&&a[i]===b[i])i++;
                    if(a[i]==="1"&&b[i]==="2")stmt.paging=[a.slice(0,i),a.slice(i+1)];
                }
                statements.push(stmt);
            }
            if(replay && (statements.length!==1 || !statements[0].replayable || statements[0].originalSql!==body.sql))fail("仅允许重新执行原始只读查询");
            if(!statements.length)fail("请输入 SQL");
            // An intervening USE, CALL or DDL can change the meaning of an unqualified table.
            if(statements.some(s=>s.command!=="SELECT" || !s.replayable))for(const s of statements)delete s.rowSource;
            if(!preflight && statements.some(s=>["CREATE","DROP","ALTER","RENAME","TRUNCATE"].includes(s.command)))invalidateDdl(req.id);
            return ok({...cfg,statements});
        }
        return ok(cfg);
    }
    if(req.op==="overview"){
        const info=body.info ?? "";
        const overview=parseRedisOverview(info,parseDatabasesConfig(body.config));
        return ok({...overview,keyspaceAvailable:overview.keyspace.length>0 || /^# Keyspace\s*$/mi.test(info)});
    }
    if(req.op==="prepare") return ok(prepare(body,true,req));
    if(req.op==="finish") return ok(finish(body,req.output));
    const parts=path.replace(/\/$/,"").split("/").map(decodeURIComponent);
    const [area,...rest]=parts;
    if(area==="mcpSettings" && (Array.isArray(body?.permissions)||body?.enabled===true)){
        const saved=method==="PATCH" && rest[0]==="keys"
            ? listMcpKeys().find(key=>key.id===rest[1])?.permissions??[] : [];
        if(body.enabled===true && (Array.isArray(body.permissions)?body.permissions:saved).some(p=>
            (p==="project"||p==="git")&&!req.allowedPermissions?.includes(p)))
            fail("不能启用超出当前服务端权限的密钥",403);
        if(Array.isArray(body.permissions) && body.permissions.some(p=>!req.allowedPermissions?.includes(p)&&!saved.includes(p)))
            fail("不能授予未持有的 MCP 权限",403);
    }
    if(area==="documentViewer"&&rest[0]==="progress")return ok(progress(method,rest[1],body));
    if(area==="httpClient"){
        const response=beforeHttp(req,rest);
        if(response!==undefined)return ok(response);
    }
    if(area==="httpClient"&&rest[0]!=="loadtests")return ok(await http(method,rest,body,req.query,req.uploads,req));
    if(area==="databaseManager"){
        if(method!=="GET" && headers["x-super-toolbox-database"]!=="1")fail("请求来源未授权",403);
        requireVaultUnlocked();
    }
    if(area==="databaseManager"){
        if(rest[0]==="connections"&&rest[1]&&method!=="GET"&&(rest.length===2||rest[2]==="ddl"))invalidateDdl(rest[1]);
        if(method==="POST"&&rest.join("/")==="query/diagnostics")return ok(await editor(null,"query/diagnostics",body));
        if(rest[0]==="connections"&&rest.length===4){
            const action=rest.slice(2).join("/");
            if(method==="GET"&&action==="ddl/column")return ok(await editor(rest[1],action,req.query));
            if(method==="POST"&&["ddl/reference","query/hover"].includes(action))return ok(await editor(rest[1],action,body));
        }
        if(rest[0]==="connections"&&rest.length===3){
            if(method==="POST"&&rest[2]==="ddl")return ok(await editor(rest[1],"ddl",body));
            if(method==="GET"&&rest[2]==="collations")return ok(await editor(rest[1],"collations",req.query));
        }
    }
    const redisPreference=area==="vault" && rest.length===1 && ["redis-key-filter","redis-selected-dbs"].includes(rest[0]);
    if(workspace && area==="vault" && !redisPreference)
        fail("接口不存在",404);
    if(!redisPreference && ["vault","mysqlConn","databaseManager","mcpSettings"].includes(area)&&method!=="GET"&&
        (area!=="databaseManager"||rest[0]==="connections"&&rest.length===2))expireSessions();
    if(area==="vault" && ["set-key","unlock"].includes(rest[0])){
        if(!Number.isSafeInteger(body.idleTimeout)||body.idleTimeout<1||!["hours","minutes"].includes(body.idleUnit)) fail("无效的自动锁定时间");
    }
    for(const r of routes){
        if(r.method!==method||parts.length!==r.pattern.length)continue;
        const params={};
        if(!r.pattern.every((p,i)=>{
            if(!p.startsWith(":"))return p===parts[i];
            params[p.slice(1)]=parts[i];return true;
        }))continue;
        req.params=params;
        const reply={header(k,v){if(k==="Set-Cookie")req.cookie=v;},send:v=>v};
        for(const hook of r.hooks){const denied=await hook(req,reply);if(denied)return denied;}
        try{return await r.handler(req,reply);}
        catch(e){if(r.app.handleError)return r.app.handleError(e,req,reply);throw e;}
    }
    return ok(await tools(area,method,rest,body,req.query));
}
globalThis.expireMysqlSessions=expireSessions;
globalThis.dispatch=async raw=>{
    const req=JSON.parse(raw);
    useDocs(req.docs);
    try{
        installShares(req);
        const response=await dispatch(req);
        appendShares(req,response);
        const overwritten=response?.success?req.overwritten:undefined;
        return JSON.stringify({response,cookie:req.cookie,overwritten});
    }catch(e){
        // QuickJS can throw null when even allocating the Error object fails.
        if(e==null || (e instanceof Error && e.name==="InternalError" && e.message==="out of memory")){
            const memory=e!=null;
            return JSON.stringify({runtimeFault:true,response:{
                code:500,success:false,result:null,
                message:memory?"存储引擎内存不足":"存储引擎异常，未收到错误详情"
            }});
        }
        if(e.fetchDoc)return JSON.stringify({fetchDoc:e.fetchDoc});
        return JSON.stringify({response:{code:e.statusCode??400,message:e.message??"存储操作失败",success:false,result:null,vaultLocked:e.vaultLocked}});
    }finally{setConnectionShares();releaseRedis();useDocs();}
};
