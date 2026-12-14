import {exportHttpClientZip, previewHttpClientZip} from "../../server/src/utils/httpClientIo.ts";
import {openShareInner} from "../../server/src/utils/dataShareEnvelope.ts";
import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import * as store from "../../server/src/utils/vaultDb.ts";
import * as vault from "../../server/src/utils/vaultService.ts";
import * as json from "../../server/src/utils/jsonEditStore.ts";
import * as h from "../../server/src/utils/httpClientStore.ts";
import * as mysql from "../../server/src/utils/mysqlConnStore.ts";
import * as redis from "../../server/src/utils/redisAccountStore.ts";
import {createDatabaseConsole} from "../../server/src/utils/databaseConsoleStore.ts";
import {mcpKeyFromAuthorization} from "../../server/src/utils/mcpSettingsStore.ts";

test("Node WAL fixture → Rust copy, unlock, edit, rotate, reopen → Node",async t=>{
    const dir=await mkdtemp(join(tmpdir(),"sqlite-compat-"));
    const src=join(dir,"node"),dst=join(dir,"rust");
    await writeFile(join(dir,"index.html"),"fixture");
    process.env.SQLITE_DIR=src;
    const key=randomUUID(),newKey=randomUUID(),secret=randomUUID();
    const idle={idleTimeout:10,idleUnit:"minutes"};
    let processHandle,base,cookie="";
    async function stop(){
        if(!processHandle || processHandle.exitCode!==null || processHandle.signalCode)return;
        const done=once(processHandle,"exit");processHandle.kill();await done;processHandle=null;
    }
    t.after(async()=>{await stop();store.closeVaultDb();await rm(dir,{recursive:true,force:true});});
    async function start(copy,target=dst){
        const env={...process.env,NODE_TOOLS_DATA:target,NODE_TOOLS_WEB:dir,NODE_TOOLS_BIND:"127.0.0.1:0"};
        if(copy)env.NODE_TOOLS_IMPORT_SQLITE=join(src,"app-store.db");
        else delete env.NODE_TOOLS_IMPORT_SQLITE;
        processHandle=spawn(process.env.NODE_TOOLS_TEST_BIN||"rust-server/target/debug/node-tools-server",[],{env,stdio:["ignore","pipe","inherit"]});
        const [line]=await Promise.race([once(processHandle.stdout,"data"),once(processHandle,"exit").then(()=>{throw Error("启动失败")})]);
        base=String(line).trim().split(" ").at(-1);
    }
    async function api(path,body,method=body?"POST":"GET",code=200){
        const res=await fetch(base+path,{method,headers:{"content-type":"application/json",cookie,"x-node-tools-database":"1","x-node-tools-mcp-settings":"1"},body:JSON.stringify(body)});
        if(res.headers.has("set-cookie"))cookie=res.headers.get("set-cookie").split(";")[0];
        const data=await res.json();
        assert.equal(data.code,code,path+" "+data.message);
        return data.result;
    }
    store.ensureVaultDb();
    json.createJsonEditFile({id:"fixture",name:"未格式化",jsonText:"{broken"});
    json.setJsonEditActiveFileId("fixture");
    const collection=h.createCollection("fixture");
    const env=h.createEnvironment("local",[{key:"token",value:secret}]);
    const req=h.createRequest({collectionId:collection.id,name:"测试",method:"GET",url:"http://localhost/",authMode:"bearer",auth:{token:secret}});
    const conn=mysql.createMysqlConn({name:"local",host:"127.0.0.1",port:3306,user:"test",password:secret});
    createDatabaseConsole(conn.id,{sql:"SELECT 1",database:null});
    const account=redis.createRedisAccount({name:"local",host:"127.0.0.1",port:6379,password:secret});
    await start(true,join(dir,"device"));
    assert.equal((await api("/httpClient/requests/"+req.id)).auth.token,secret);
    await stop();
    vault.setUserKey({...idle,key,confirmKey:key,hint:"fixture"});
    vault.putCipherPlain("demo",secret);
    await start(true);
    assert.equal((await api("/vault/status")).unlocked,false);
    await api("/databaseManager/connections",undefined,"GET",403);
    await api("/vault/unlock",{...idle,key:"invalid"},"POST",400);
    assert.equal((await api("/vault/status")).failCount,1);
    await api("/vault/unlock",{...idle,key});
    assert.equal((await api("/vault/ciphers/demo")).plaintext,secret);
    assert.equal((await api("/jsonEditor/active")).activeFileId,"fixture");
    assert.equal((await api("/jsonEditor/files/fixture")).json_text,"{broken");
    await api("/jsonEditor/files/fixture",{json_text:"[123]"},"PUT");
    assert.equal(json.getJsonEditFile("fixture").jsonText,"{broken");
    assert.equal((await api("/databaseManager/connections"))[0].id,conn.id);
    assert.equal((await api("/databaseManager/workspace-tabs"))[0].console.sql,"SELECT 1");
    assert.equal((await api("/redis/connections"))[0].id,account.id);
    assert.equal((await api("/httpClient/requests/"+req.id)).auth.token,secret);
    assert.equal((await api("/httpClient/environments/"+env.id+"/vars"))[0].value,secret);
    await api("/httpClient/environments/"+env.id+"/vars",[{key:"token",value:"changed"}],"PUT");
    await api("/httpClient/send",{id:req.id,url:base+"/healthz",postScript:'pm.test("success",()=>{if(pm.response.code!==200)throw Error("bad")})'});
    const mcp=await api("/mcpSettings/keys",{name:"fixture",permissions:["strings"]});
    assert.equal((await api("/mcpSettings")).keys.length,1);
    const rpc=(method,params={},token=mcp.token)=>fetch(base+"/mcp",{
        method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})
    });
    assert.equal((await rpc("initialize",{},"bad")).status,401);
    assert.equal((await (await rpc("initialize")).json()).result.serverInfo.name,"node-tools");
    assert.equal((await (await rpc("tools/list")).json()).result.tools.length,5);
    const result=await (await rpc("tools/call",{name:"string_base64",arguments:{input:"中文",operation:"encode"}})).json();
    assert.equal(result.result.structuredContent.text,Buffer.from("中文").toString("base64"));
    assert.equal((await (await rpc("tools/call",{name:"mysql_list_connections"})).json()).error.code,-32602);
    const httpKey=await api("/mcpSettings/keys",{name:"http",permissions:["http.read","http.execute"]});
    const invoke=async name=>(await (await rpc("tools/call",{name,arguments:{requestId:req.id}},httpKey.token)).json()).result;
    assert.equal((await invoke("http_send_saved")).structuredContent.response.status,200);
    assert.equal((await invoke("http_latest_response")).structuredContent.response.status,200);
    await writeFile(join(dir,"test.log"),"2026-11-03 07:12:23 demo\nline two\n");
    const roots=await api("/mcpSettings/log-directories",{paths:[dir]},"PUT");
    const logsKey=await api("/mcpSettings/keys",{name:"logs",permissions:["logs.read"]});
    const logs=async (name,args)=>(await (await rpc("tools/call",{name,arguments:{directoryId:roots[0].id,...args}},logsKey.token)).json()).result;
    assert.equal((await logs("log_search",{query:"demo"})).structuredContent.matches[0].line,1);
    assert.equal((await logs("log_locate_time",{time:"2026-11-03 07:12"})).structuredContent.matches[0].distanceMs,23000);
    assert.equal((await logs("log_read_lines",{path:"../test.log",startLine:1})).isError,true);
    const options={collectionIds:[collection.id],environmentIds:[env.id],password:secret};
    const exported=await api("/httpClient/export",options);
    const preview=await previewHttpClientZip(Buffer.from(exported.base64,"base64"),secret);
    assert.equal(preview.collections[0].name,"fixture");
    const original=await exportHttpClientZip(options);
    const incoming={base64:Buffer.from(original).toString("base64"),password:secret};
    assert.equal((await api("/httpClient/import/preview",incoming)).collections[0].conflict,true);
    await api("/httpClient/import/preview",{...incoming,password:"invalid"},"POST",400);
    await api("/httpClient/import/commit",{...incoming,decisions:[{kind:"collection",name:"fixture",action:"rename",suffix:"copy"},{kind:"environment",name:"local",action:"skip"}]});
    assert.equal((await api("/httpClient/collections")).length,2);
    const envelope=await api("/dataShare/export",{categories:["json"],shareKey:secret,confirmShareKey:secret});
    assert.ok(openShareInner(envelope,secret));
    assert.ok(await api("/dataShare/preview",{shareKey:secret,envelope}));
    assert.equal(await api("/json/timeToTimestamp",{input:"2023-01-01T00:00:00Z",unit:"s"}),"1672531200");
    assert.match((await api("/codeConvert/javaToDts",{sources:[{content:"public class Student { public int age; }"}]})).dts,/Student/);
    const contentMd5=randomUUID().replaceAll("-","");
    await api("/documentViewer/progress",{contentMd5,docType:"pdf",fileName:"demo.pdf",pageNumber:5,zoom:2});
    await api("/vault/modify-key",{oldKey:key,newKey,confirmNewKey:newKey});
    await stop();
    // A second import must not replace the modified Rust database.
    const duplicate=spawn(process.env.NODE_TOOLS_TEST_BIN||"rust-server/target/debug/node-tools-server",[],{
        env:{...process.env,NODE_TOOLS_DATA:dst,NODE_TOOLS_WEB:dir,NODE_TOOLS_BIND:"127.0.0.1:0",NODE_TOOLS_IMPORT_SQLITE:join(src,"app-store.db")},
        stdio:"ignore",timeout:5000
    });
    const [exitCode]=await once(duplicate,"exit");
    assert.equal(exitCode,1);
    await start(false);
    assert.equal((await api("/vault/status")).unlocked,false);
    await api("/vault/unlock",{...idle,key:newKey});
    assert.equal((await api("/jsonEditor/files/fixture")).json_text,"[123]");
    assert.equal((await api("/documentViewer/progress/"+contentMd5)).pageNumber,5);
    assert.equal((await api("/httpClient/logs/latest?requestId="+req.id)).tests[0].passed,true);
    await stop();
    store.closeVaultDb();
    process.env.SQLITE_DIR=dst;
    store.ensureVaultDb();
    vault.unlockUserKey({...idle,key:newKey});
    assert.equal(vault.getCipherPlain("demo"),secret);
    assert.equal(json.getJsonEditFile("fixture").jsonText,"[123]");
    assert.equal(h.listEnvVars(env.id)[0].value,"changed");
    assert.equal(h.getRequest(req.id).auth.token,secret);
    assert.equal(mysql.getDatabaseCredentials(conn.id).password,secret);
    assert.equal(redis.getRedisAccountForConnect(account.id).password,secret);
    assert.equal(mcpKeyFromAuthorization("Bearer "+mcp.token).id,mcp.key.id);
    assert.equal(store.getVaultDb().pragma("integrity_check",{simple:true}),"ok");
});
