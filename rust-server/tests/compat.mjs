import {openShareInner,sealShareInner} from "./share-fixture.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {startStandalone} from "./standalone.mjs";
import {once} from "node:events";
import {mkdtemp,readFile,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";

test("portable imports, account workspace edits, password change, restart and exports",async t=>{
    const dir=await mkdtemp(join(tmpdir(),"account-compat-"));
    const password=randomUUID(),newPassword=randomUUID(),secret=randomUUID();
    let request;
    let processHandle,base,cookie="";
    async function stop(){
        if(!processHandle || processHandle.exitCode!==null || processHandle.signalCode)return;
        const done=once(processHandle,"exit");processHandle.kill();await done;processHandle=null;
    }
    t.after(async()=>{
        await stop();
        await rm(dir,{recursive:true,force:true});
    });
    async function start(password,restart=false){
        ({service:processHandle,base,request}=await startStandalone(dir,{password,restart}));
        cookie="";
    }
    async function api(path,body,method=body?"POST":"GET",code=200){
        const res=await request(base+path,{method,headers:{"content-type":"application/json",cookie,"x-node-tools-database":"1","x-node-tools-mcp-settings":"1"},body:JSON.stringify(body)});
        if(res.headers.has("set-cookie"))cookie=res.headers.get("set-cookie").split(";")[0];
        const data=await res.json();
        assert.equal(data.code,code,path+" "+data.message);
        return data.result;
    }
    const advanced={
        transport:{tls:true,ca:"fixture-ca",serverPublicKey:"fixture-public-key",
            ssh:{host:"jump.example",port:22,user:"test",auth:"key",fingerprint:"SHA256:"+"A".repeat(43)}},
        settings:{readOnly:true,transaction:"manual",switchSchema:"disabled",databases:["demo"]},
        sshSecret:randomUUID()
    };
    const fixture={shareKey:secret,envelope:sealShareInner({
        exportedAt:new Date().toISOString(),categories:["json","mysql","redis"],sqlProjects:[],cos:[],
        jsonEdit:[{id:"fixture",name:"未格式化",jsonText:"{broken"}],
        mysql:[{id:"m",name:"local",host:"127.0.0.1",port:3306,user:"test",password:secret,...advanced}],
        redis:[{id:"r",name:"local",host:"127.0.0.1",port:6379,db:0,username:"",tls:false,password:secret}]
    },secret)};
    await start(password);
    const {items}=await api("/dataShare/preview",fixture);
    assert.equal(items.length,3);
    await api("/dataShare/commit",{...fixture,decisions:items.map(({kind,sourceId})=>({kind,sourceId,action:"create"}))});
    const file=(await api("/jsonEditor/files")).find(f=>f.name==="未格式化");
    const filePath="/jsonEditor/files/"+file.id;
    await api("/jsonEditor/active",{activeFileId:file.id},"PUT");
    assert.equal((await api("/jsonEditor/active")).activeFileId,file.id);
    assert.equal((await api(filePath)).json_text,"{broken");
    await api(filePath,{json_text:"[123]"},"PUT");
    assert.equal(openShareInner(fixture.envelope,secret).jsonEdit[0].jsonText,"{broken");
    const [conn]=await api("/databaseManager/connections");
    await api("/databaseManager/query-consoles",{connectionId:conn.id,sql:"SELECT 1",database:null});
    assert.equal((await api("/databaseManager/workspace-tabs"))[0].console.sql,"SELECT 1");
    const [account]=await api("/redis/connections");
    assert.equal(account.name,"local");
    const col=await api("/httpClient/collections",{name:"fixture"});
    const workspaceEnv=await api("/httpClient/environments",{name:"local",vars:[{key:"token",value:secret}]});
    const req=await api("/httpClient/requests",{collectionId:col.id,name:"测试",method:"GET",url:base+"/healthz",authMode:"bearer",auth:{token:secret}});
    assert.equal((await api("/httpClient/requests/"+req.id)).auth.token,secret);
    const vars="/httpClient/environments/"+workspaceEnv.id+"/vars";
    assert.equal((await api(vars))[0].value,secret);
    await api(vars,[{key:"token",value:"changed"}],"PUT");
    await api("/httpClient/send",{id:req.id,url:base+"/healthz",postScript:'pm.test("success",()=>{if(pm.response.code!==200)throw Error("bad")})'});
    const mcp=await api("/mcpSettings/keys",{name:"fixture",permissions:["strings"]});
    assert.equal((await api("/mcpSettings")).keys.length,1);
    const rpc=(method,params={},token=mcp.token)=>fetch(base+"/mcp",{
        method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})
    });
    assert.equal((await rpc("initialize",{},"bad")).status,401);
    assert.equal((await (await rpc("initialize")).json()).result.serverInfo.name,"Super Toolbox");
    const strings=(await (await rpc("tools/list")).json()).result.tools;
    assert.ok(strings.some(tool=>tool.name==="string_base64"));
    assert.ok(strings.every(tool=>tool.name.startsWith("string_")));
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
    const exported=await api("/httpClient/export",{collectionIds:[col.id],environmentIds:[workspaceEnv.id],password:secret});
    const preview=await api("/httpClient/import/preview",{base64:exported.base64,password:secret});
    assert.equal(preview.collections[0].name,"fixture");
    assert.equal(preview.environments[0].name,"local");
    // Static archive from the legacy native encoder with synthetic credentials.
    const original=await readFile(new URL("./fixtures/http-legacy.zip",import.meta.url));
    const incoming={base64:original.toString("base64"),password:"portable-key"};
    assert.equal((await api("/httpClient/import/preview",incoming)).collections[0].conflict,true);
    await api("/httpClient/import/preview",{...incoming,password:"invalid"},"POST",400);
    await api("/httpClient/import/commit",{...incoming,decisions:[{kind:"collection",name:"fixture",action:"rename",suffix:"copy"},{kind:"environment",name:"local",action:"skip"}]});
    const collections=await api("/httpClient/collections");
    assert.equal(collections.length,2);
    const imported=collections.find(c=>c.name==="fixture-copy");
    const [saved]=(await api("/httpClient/collections/"+imported.id+"/tree")).requests;
    assert.equal((await api("/httpClient/requests/"+saved.id)).auth.token,"fixture-token");
    assert.equal((await api(vars))[0].value,"changed");
    const shareKey=randomUUID();
    const exportMysql=async()=>{
        const envelope=await api("/dataShare/export",{categories:["mysql"],shareKey,confirmShareKey:shareKey});
        assert.equal(envelope.format,"super-toolbox-share");
        return openShareInner(envelope,shareKey);
    };
    const backup=await exportMysql();
    const basic={id:conn.id,name:"local",host:"127.0.0.1",port:3306,user:"test",password:secret};
    assert.deepEqual(backup.mysql,[{...basic,...advanced}]);
    const packet=record=>({shareKey,envelope:sealShareInner({...backup,mysql:[record]},shareKey)});
    const restore=(record,action="overwrite",code=200)=>api("/dataShare/commit",{
        ...packet(record),decisions:[{kind:"mysql",sourceId:conn.id,action,suffix:"copy"}]
    },"POST",code);
    const metadata=JSON.stringify(await api("/dataShare/preview",packet(backup.mysql[0])));
    assert.ok(!metadata.includes(advanced.sshSecret)&&!metadata.includes(secret));
    await restore({...backup.mysql[0],sshSecret:undefined},"overwrite",400);
    await restore({...basic,user:"legacy"});
    assert.deepEqual((await exportMysql()).mysql,[{...basic,user:"legacy",...advanced}]);
    await restore({...basic,transport:{},settings:{}});
    assert.deepEqual((await exportMysql()).mysql,[{...basic,transport:{},settings:{}}]);
    await restore(backup.mysql[0],"rename");
    const copy=(await exportMysql()).mysql.find(row=>row.name==="local-copy");
    assert.notEqual(copy.id,conn.id);
    assert.deepEqual(copy,{...basic,...advanced,id:copy.id,name:"local-copy"});
    await restore(backup.mysql[0]);
    const envelope=await api("/dataShare/export",{categories:["json"],shareKey:secret,confirmShareKey:secret});
    assert.equal(openShareInner(envelope,secret).jsonEdit[0].jsonText,"[123]");
    assert.ok(await api("/dataShare/preview",{shareKey:secret,envelope}));
    assert.equal(await api("/json/timeToTimestamp",{input:"2023-01-01T00:00:00Z",unit:"s"}),"1672531200");
    assert.match((await api("/codeConvert/javaToDts",{sources:[{content:"public class Student { public int age; }"}]})).dts,/Student/);
    const contentMd5=randomUUID().replaceAll("-","");
    await api("/documentViewer/progress",{contentMd5,docType:"pdf",fileName:"demo.pdf",pageNumber:5,zoom:2});
    await api("/accounts/change",{action:"password",currentPassword:password,password:newPassword});
    await stop();
    await assert.rejects(
        startStandalone(dir,{restart:true,legacyImport:join(dir,"legacy","app-store.db")}),
        /Legacy SQLite import rejected/
    );
    await start(newPassword,true);
    assert.equal((await api(filePath)).json_text,"[123]");
    assert.equal((await api("/documentViewer/progress/"+contentMd5)).pageNumber,5);
    assert.equal((await api("/httpClient/logs/latest?requestId="+req.id)).tests[0].passed,true);
    assert.equal((await api(vars))[0].value,"changed");
    assert.equal((await api("/httpClient/requests/"+req.id)).auth.token,secret);
    const restored=openShareInner(await api("/dataShare/export",{categories:["mysql","redis"],shareKey:secret,confirmShareKey:secret}),secret);
    assert.deepEqual(restored.mysql.find(row=>row.id===conn.id),{...basic,...advanced});
    assert.equal(restored.redis.find(row=>row.id===account.id).password,secret);
    assert.equal((await rpc("initialize")).status,200);
});
