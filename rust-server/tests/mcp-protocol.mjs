import test from "node:test";
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp,readFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startStandalone} from "./standalone.mjs";

const current="2026-07-28";
const legacy=["2025-11-25","2025-06-18","2025-03-26"];
const versionKey="io.modelcontextprotocol/protocolVersion";
const capsKey="io.modelcontextprotocol/clientCapabilities";
const infoKey="io.modelcontextprotocol/serverInfo";
const call={name:"string_base64",arguments:{operation:"encode",input:"abc"}};

test("MCP HTTP protocol compatibility",async t=>{
    const dir=await mkdtemp(join(tmpdir(),"toolbox-mcp-protocol-"));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const {service,request,base}=await startStandalone(dir);
    t.after(async()=>{
        if(service.exitCode!==null||service.signalCode)return;
        const done=once(service,"exit");
        service.kill();
        await done;
    });
    const app=JSON.parse(await readFile(new URL("../../app-client/src-tauri/tauri.conf.json",import.meta.url)));
    const key=await request(base+"/mcpSettings/keys",{
        method:"POST",headers:{"content-type":"application/json","x-node-tools-mcp-settings":"1"},
        body:JSON.stringify({name:"fixture",permissions:["strings","json.script"]})
    });
    const {token}=(await key.json()).result;
    async function rpc(method,params={},options={}){
        const {version=current,headers={},status=200}=options;
        const modern=!legacy.includes(version);
        const routing=new Headers({
            authorization:"Bearer "+token,"content-type":"application/json",
            accept:"application/json, text/event-stream"
        });
        if(version!=="2025-03-26")routing.set("MCP-Protocol-Version",version);
        if(modern){
            routing.set("Mcp-Method",method);
            if(method==="tools/call")routing.set("Mcp-Name",params.name);
            params={_meta:{[versionKey]:version,[capsKey]:{}},...params};
        }
        for(const [k,v] of Object.entries(headers))v===null?routing.delete(k):routing.set(k,v);
        const res=await fetch(base+"/mcp",{method:"POST",headers:routing,
            body:JSON.stringify({jsonrpc:"2.0",id:"check",method,params})});
        assert.equal(res.status,status,method+" "+version);
        if(status===401||status===403)return;
        const packet=await res.json();
        assert.equal(packet.id,"check");
        assert.deepEqual(Object.keys(packet).sort(),[packet.error?"error":"result","id","jsonrpc"].sort());
        if(packet.result&&modern){
            assert.equal(packet.result.resultType,"complete");
            assert.deepEqual(packet.result._meta[infoKey],{name:app.productName,version:app.version});
        }
        if(packet.result&&!modern)assert.equal(packet.result.resultType,undefined);
        return packet;
    }
    await t.test("direct call before discovery and optional clientInfo",async()=>{
        assert.equal((await rpc("tools/call",call)).result.structuredContent.text,"YWJj");
        const {result}=await rpc("server/discover");
        assert.deepEqual(result.supportedVersions,[current,...legacy]);
        assert.deepEqual(result.capabilities,{tools:{}});
        await rpc("server/discover",{},{headers:{authorization:"Bearer invalid"},status:401});
    });
    await t.test("same tools, scopes and results across all versions",async()=>{
        const {tools}=(await rpc("tools/list")).result;
        assert.ok(tools.some(t=>t.name===call.name));
        assert.ok(!tools.some(t=>t.name==="mysql_list_connections"));
        for(const version of [...legacy,current]){
            assert.deepEqual((await rpc("tools/list",{},{version})).result.tools,tools);
            assert.equal((await rpc("tools/call",call,{version})).result.structuredContent.text,"YWJj");
            assert.equal((await rpc("tools/call",{name:"mysql_list_connections"},{version})).error.code,-32602);
        }
    });
    await t.test("deferred Rust responses and tool validation",async()=>{
        const script={name:"json_script_run",arguments:{language:"javascript",code:"return data",source:"42"}};
        assert.equal((await rpc("tools/call",script)).result.structuredContent.text,"42");
        const invalid={name:call.name,arguments:{}};
        assert.equal((await rpc("tools/call",invalid)).result.isError,true);
        assert.equal((await rpc("tools/call",invalid,{version:legacy[0]})).error.code,-32602);
        await rpc("tools/list",{},{headers:{origin:"https://example.invalid"},status:403});
    });
    await t.test("request metadata, HTTP routing and error codes",async()=>{
        for(const headers of [{"Mcp-Method":null},{"Mcp-Name":null},{"Mcp-Name":"other"},
            {"Mcp-Method":"ping"},{"MCP-Protocol-Version":null},{"MCP-Protocol-Version":legacy[0]},
            {"Mcp-Name":"=?base64?invalid!?="}]){
            assert.equal((await rpc("tools/call",call,{headers,status:400})).error.code,-32020);
        }
        const encoded="=?base64?"+Buffer.from(call.name).toString("base64")+"?=";
        assert.equal((await rpc("tools/call",call,{headers:{"Mcp-Name":encoded}})).result.structuredContent.text,"YWJj");
        for(const _meta of [{[versionKey]:current},{[capsKey]:{}},{[versionKey]:current,[capsKey]:[]}]){
            assert.equal((await rpc("tools/list",{_meta},{status:400})).error.code,-32602);
        }
        const {error}=await rpc("server/discover",{},{status:400,version:"2099-01-01"});
        assert.equal(error.code,-32022);
        assert.deepEqual(error.data,{requested:"2099-01-01",supported:[current,...legacy]});
        assert.equal((await rpc("unknown",{},{status:404})).error.code,-32601);
        assert.equal((await rpc("unknown",{},{version:legacy[0]})).error.code,-32601);
    });
});
