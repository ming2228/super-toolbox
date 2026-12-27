import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {startStandalone} from "./standalone.mjs";

test("MCP data tools",async t=>{
    const dir=await mkdtemp(join(tmpdir(),"toolbox-mcp-data-"));
    const {MCP_FIXTURE_PASSWORD:password,...env}=process.env;
    const {service,request,base}=await startStandalone(dir,{env});
    t.after(async()=>{
        if(service.exitCode===null&&!service.signalCode){
            const done=once(service,"exit");
            service.kill();
            await done;
        }
        await rm(dir,{recursive:true,force:true});
    });
    const post=async(path,body,method="POST")=>{
        const packet=await (await request(base+path,{method,headers:{"content-type":"application/json",
            "x-node-tools-mcp-settings":"1","x-node-tools-database":"1"},body:JSON.stringify(body)})).json();
        assert.equal(packet.code,200,packet.message);
        return packet.result;
    };
    const key=async(name,permissions)=>(await post("/mcpSettings/keys",{name,permissions})).token;
    const token=await key("scripts",["strings","database.read","json.script"]);
    const other=await key("other",["json.script"]);
    const plain=await key("plain",["strings"]);
    async function call(name,args,auth=token){
        const packet=await (await fetch(base+"/mcp",{method:"POST",headers:{"content-type":"application/json",
            authorization:"Bearer "+auth},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})})).json();
        if(packet.error||packet.result.isError)throw Error(name+" "+(packet.error?.message??packet.result.content[0].text));
        return packet.result.structuredContent;
    }
    const input='{"id":9007199254740993,"v":1e-400}';
    assert.equal((await call("string_json_format",{input,space:0})).text,input);
    assert.equal((await call("string_decimal",{operation:"plus",left:"0.1",right:"0.2"})).value,"0.3");
    const script={language:"javascript",code:"return data",source:"9007199254740993"};
    await assert.rejects(call("json_script_run",script,plain));
    for(const language of ["javascript","typescript","lua",...(env.SUPER_TOOLBOX_WASI_DIR?["python","php","ruby"]:[])]){
        await t.test(language,async()=>{
            const code=language==="php"?"return $data;":"return data";
            assert.equal((await call("json_script_run",{...script,language,code})).text,script.source);
        });
    }
    const part=await call("json_script_run",{...script,code:'return "a".repeat(40000)'});
    const offset={fileId:part.fileId,offset:part.nextOffset};
    await assert.rejects(call("json_script_read",offset,other));
    const tail=await call("json_script_read",offset);
    assert.equal(Buffer.from(part.base64+tail.base64,"base64").length,40002);
    if(!password)return;
    // Optional isolated MySQL fixture with items(id BIGINT, amount DECIMAL, doc JSON).
    const {id:connectionId}=await post("/databaseManager/connections",{name:"fixture",host:"127.0.0.1",
        port:Number(env.MCP_FIXTURE_PORT),user:"root",password,settings:{readOnly:true}});
    const query=async sql=>{
        const {sessionId,taskId}=await call("mysql_execute_sql",{connectionId,database:"fixture",async:true,sql});
        return {connectionId,sessionId,taskId};
    };
    async function wait(task){
        for(let i=0;i<150;i++){
            const status=await call("mysql_query_status",task);
            if(!["stopping","running"].includes(status.status))return status;
            await delay(50);
        }
        throw Error("query still running");
    }
    for(let i=0;i<12;i++){
        const failed=await query("SELECT missing_column FROM items");
        assert.equal((await wait(failed)).status,"failed");
    }
    const task=await query("SELECT id AS dup, amount AS dup, doc FROM items ORDER BY id");
    const done=await wait(task);
    assert.equal(done.status,"completed",done.error);
    const {batchId}=await call("mysql_query_result",task);
    const args={connectionId,sessionId:task.sessionId,batchId};
    const out=await call("mysql_export_results",args);
    assert.match(out.text,/"dup":\s*9007199254740993/);
    assert.equal(typeof JSON.parse(out.text)[0].dup_2,"number");
    assert.deepEqual(JSON.parse(out.text)[0].doc,{x:1});
    const sheet=await call("mysql_export_results",{...args,format:"xlsx"});
    assert.equal(Buffer.from(sheet.base64,"base64").subarray(0,2).toString(),"PK");
    const result=await call("mysql_export_results",{...args,columns:[
        {index:0,selected:false,filter:{language:"javascript",code:'return String(raw)==="9007199254740993"'}},
        {index:1,alias:"value",transform:{language:"javascript",code:'return decimal(raw).plus("0.01")'}}
    ]});
    assert.deepEqual(JSON.parse(result.text),[{value:JSON.parse(out.text)[0].dup_2+0.01}]);
    const conflict=await query("SELECT 1 AS id, 2 AS id, 3 AS `id#2`");
    assert.equal((await wait(conflict)).status,"completed");
    const nested=await call("mysql_query_result",conflict);
    const mapped=await call("mysql_export_results",{connectionId,sessionId:conflict.sessionId,batchId:nested.batchId,
        columns:[{index:1,alias:"mapped",transform:{language:"javascript",code:'return [column,row["id#2"],row["id#3"]]'}}]});
    assert.deepEqual(JSON.parse(mapped.text),[{mapped:["id#3",3,2]}]);
    const bytes=await query("SELECT CAST('xx4142' AS BINARY) AS payload, 'information_schema' AS note");
    const binaryStatus=await wait(bytes);
    assert.equal(binaryStatus.status,"completed",binaryStatus.error);
    const binaryResult=await call("mysql_query_result",bytes);
    const binaryArgs={connectionId,sessionId:bytes.sessionId,batchId:binaryResult.batchId};
    const transformed=await call("mysql_export_results",{...binaryArgs,columns:[
        {index:0,transform:{language:"javascript",code:"return data"}}
    ]});
    assert.deepEqual(JSON.parse(transformed.text),[{payload:"xx4142"}]);
    assert.equal(transformed.transformErrors,0);
    assert.equal(JSON.parse((await call("mysql_export_results",binaryArgs)).text)[0].payload,"0x787834313432");
    // A compact row costs five bytes, independent of the label and row count.
    const label="x".repeat(64);
    const many=await query(`SELECT 1 AS ${label} FROM n a CROSS JOIN n b LIMIT 100001`);
    assert.equal((await wait(many)).status,"completed");
    const full=await call("mysql_query_result",many);
    assert.equal(full.results[0].rowCount,100001);
    const range={connectionId,sessionId:many.sessionId,batchId:full.batchId};
    const last=await call("mysql_query_results",{...range,index:0,page:4001,size:25});
    assert.deepEqual(last.rows,[["1"]]);
    const csv=await call("mysql_export_results",{...range,format:"csv"});
    assert.equal(csv.rowCount,100001);
    assert.deepEqual(JSON.parse((await call("mysql_export_results",{...range,limit:1,limitBy:"query"})).text),[{[label]:1}]);
    await call("mysql_close_session",{connectionId,sessionId:many.sessionId});
    const large=await query(`SELECT '${"x".repeat(4096)}' AS payload FROM n LIMIT 1100`);
    assert.equal((await wait(large)).status,"completed");
    const partial=await call("mysql_query_result",large);
    assert.equal(partial.results[0].rowCount,Math.floor(4194304/4100));
    assert.match(partial.results[0].truncationReason,/4 MiB/);
    await assert.rejects(call("mysql_export_results",{connectionId,sessionId:large.sessionId,batchId:partial.batchId}),/4 MiB/);
    await call("mysql_close_session",{connectionId,sessionId:large.sessionId});
    const slow=await query("SELECT COUNT(*) FROM n a CROSS JOIN n b CROSS JOIN n c");
    await delay(150);
    await post("/vault/redis-key-filter",{locked:true,value:"cache"},"PUT");
    await post("/vault/redis-selected-dbs",{},"PUT");
    assert.equal((await call("mysql_query_status",slow)).status,"running");
    assert.equal((await call("mysql_export_results",args)).text,out.text);
    await call("mysql_stop_query",slow);
    assert.match((await wait(slow)).status,/stopped|cancelled/);
});
