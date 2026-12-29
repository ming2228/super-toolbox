import {startStandalone} from "./standalone.mjs";
import {once} from "node:events";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {test,before,after} from "node:test";
import assert from "node:assert/strict";
let request, service, dir, base, url, calls=0;
const echo=createServer(async(req,res)=>{
    calls++;
    if(req.url==="/echo/set")res.setHeader("set-cookie",["a=1; Path=/","b=2; Path=/"]);
    let body="";
    for await(const chunk of req)body+=chunk;
    res.setHeader("content-type","application/json");
    if(req.url==="/echo/exact")return res.end(body);
    res.end(JSON.stringify({body,url:req.url,headers:req.headers}));
});
before(async()=>{
    dir=await mkdtemp(join(tmpdir(),"rust-http-"));
    echo.listen(0,"127.0.0.1");
    await once(echo,"listening");
    url="http://127.0.0.1:"+echo.address().port+"/echo";
    ({service,base,request}=await startStandalone(dir));
    base+="/httpClient/";
});
after(async()=>{
    echo.close();
    if(service && service.exitCode===null && service.signalCode===null){
        const exited=once(service,"exit");
        service.kill();
        await exited;
    }
    if(dir) await rm(dir,{recursive:true,force:true,maxRetries:5});
});
async function call(path,body,method=body?"POST":"GET"){
    const form=body instanceof FormData;
    const r=await request(base+path,{method,body:form?body:JSON.stringify(body),
        headers:form?{}:{"content-type":"application/json"},signal:AbortSignal.timeout(8000)});
    return r.json();
}
async function api(...args){
    const r=await call(...args);
    assert.equal(r.code,200,r.message);
    return r.result;
}
test("saved draft, inherited ops, exact signed bytes, environment writeback",async()=>{
    const col=await api("collections",{name:"test",preOps:[{type:"setHeader",key:"x-inherited",value:"ok"}]});
    const env=await api("environments",{name:"test",vars:[{key:"token",value:"old"}]});
    const req=await api("requests",{name:"sign",collectionId:col.id,method:"POST",url});
    const result=await api("send",{id:req.id,environmentId:env.id,bodyMode:"json",bodyText:'{"id":"{{late}}","nonce":"@guid"}',
        headers:[{key:"x-sign",value:"",enabled:false}],
        preOps:[{type:"script",code:`
            pm.environment.set("late","ready");
            const payload=JSON.parse(pm.request.body.raw);
            payload.literal="@guid";
            pm.request.body.raw=JSON.stringify(payload);
            const head=pm.request.headers.all().find(h=>h.key==="x-sign");
            head.disabled=false;
            head.value=require("crypto-js").SHA1("fixture:"+pm.request.body.raw).toString();
            pm.request.headers.add({key:"x-added",value:"yes"});
        `},{type:"script",code:'if(pm.request.headers["x-added"]!=="yes")throw Error("header");'}],
        postOps:[{type:"script",code:'pm.environment.set("token","new");pm.test("signed",()=>{if(pm.response.json().body!==pm.request.body.raw)throw Error("body")})'}],
        assertions:[{type:"status",op:"eq",value:200},{type:"jsonpath",path:"$.url",op:"eq",value:"/echo"},
            {type:"script",code:'pm.test("expected failure",()=>{throw Error("no")})'}]});
    const seen=JSON.parse(result.body);
    assert.equal(seen.headers["x-sign"],createHash("sha1").update("fixture:"+seen.body).digest("hex"));
    assert.equal(seen.headers["x-added"],"yes");
    assert.equal(seen.headers["x-inherited"],"ok");
    assert.equal(JSON.parse(seen.body).literal,"@guid");
    assert.notEqual(JSON.parse(seen.body).nonce,"@guid");
    assert.equal(JSON.parse(seen.body).id,"ready");
    assert.deepEqual(result.tests.map(t=>t.passed),[true,true,true,false]);
    const vars=await api("environments/"+env.id+"/vars");
    assert.deepEqual(vars.map(v=>v.value),["new"]);
    assert.equal((await api("logs/latest?requestId="+req.id)).status,200);
});
test("async timer, nested requests and urlencoded edits",async()=>{
    const r=await api("send",{url,method:"POST",bodyMode:"urlencoded",formItems:[{key:"a",value:"1"}],
        preScript:`await new Promise(r=>setTimeout(r,5));
        const res=await pm.sendRequest({url:pm.request.url+"?nested=yes"});
        console.log(res.json().url);
        pm.request.body.urlencoded[0].value="a b";`,
        postScript:'await pm.sendRequest({url:pm.request.url});'});
    assert.deepEqual(r.logs,["/echo?nested=yes"]);
    assert.equal(r.preRequests.length,1);
    assert.equal(r.postRequests.length,1);
    assert.equal(JSON.parse(r.body).body,"a=a+b");
});
test("multipart uploads preserve file bytes and script edits",async()=>{
    const fd=new FormData();
    fd.append("payload",JSON.stringify({url,method:"POST",bodyMode:"multipart",
        formItems:[{id:"1",kind:"text",key:"key",value:"old"},{id:"2",kind:"file",key:"upload"}],
        preScript:'pm.request.body.formdata[0].value="changed"'}));
    fd.append("__file_2",new Blob(["fixture bytes"]),"fixture.txt");
    const r=await api("send",fd);
    assert.match(JSON.parse(r.body).body,/changed[\s\S]*fixture bytes/);
});
test("module rejection and timeouts prevent outgoing requests",async()=>{
    const start=calls;
    for(const [code,pattern] of [['require("fs")',/不支持/],['while(true){}',/interrupt|timed out/i],['await new Promise(()=>{})',/timed out/]]){
        const r=await call("send",{url,preScript:code});
        assert.equal(r.code,400);
        assert.match(r.message,pattern);
    }
    assert.equal(calls,start);
});
test("script signs the interpolated UTF-8 body and reports assertions in order",async()=>{
    const result=await api("send",{url,method:"POST",query:[],headers:[],bodyMode:"raw",bodyText:"{{user}}",authMode:"none",auth:{},
        preScript:`pm.environment.set("user","中文"); pm.request.headers["x-test"]=require("crypto-js").SHA1(pm.request.body.raw).toString();`,
        postScript:`pm.test("echo",()=>{if(pm.response.json().body!=="中文")throw Error("body")}); console.log(pm.response.code);`,
        assertions:[{type:"status",op:"eq",value:200},{type:"header",name:"content-type",op:"contains",value:"json"},
            {type:"jsonpath",path:"$.url",op:"eq",value:"/echo"},{type:"var",key:"user",op:"eq",value:"中文"}]});
    const seen=JSON.parse(result.body);
    assert.equal(seen.body,"中文");
    assert.equal(seen.headers["x-test"],createHash("sha1").update("中文").digest("hex"));
    assert.equal(result.status,200);
    assert.deepEqual(result.logs,["200"]);
    assert.deepEqual(result.tests,[
        "echo","status eq 200","header content-type contains json","JSONPath $.url eq","var user eq"
    ].map(name=>({name,passed:true})));
});
test("HTTP scripts and assertions keep decimal and integer precision across the native bridge",async()=>{
    const result=await api("send",{url:url+"/exact",method:"POST",bodyMode:"json",
        bodyText:'{"id":9007199254740993,"amount":1.234567890123456789}',
        preScript:'const obj=JSON.parse(pm.request.body.raw);obj.id+=1n;obj.amount=decimal(obj.amount).plus("0.1");pm.request.body.raw=JSON.stringify(obj)',
        postScript:'console.log(pm.response.json());pm.test("amount",()=>{if(!pm.response.json().amount.eq("1.334567890123456789"))throw Error("precision")})',
        assertions:[{type:"jsonpath",path:"$.id",op:"gt",value:"9007199254740993"},
            {type:"script",code:'pm.test("id",()=>{if(pm.response.json().id!==9007199254740994n)throw Error("id")})'}]});
    assert.equal(result.body,'{"id":9007199254740994,"amount":1.334567890123456789}');
    assert.deepEqual(result.logs, [result.body]);
    assert.deepEqual(result.tests.map(t=>t.passed),[true,true,true]);
});
test("disallowed origin and missing IDs are rejected",async()=>{
    const res=await request(base+"collections",{headers:{origin:"https://example.org"}});
    assert.equal((await res.json()).code,403);
    assert.equal((await (await fetch(base+"collections")).json()).code,401);
    assert.equal((await call("send",{id:"missing",url})).code,400);
    assert.ok((await api("collections")).every(c=>c.id));
});
test("saved case, default values, nested polling and cycle rejection",async()=>{
    const col=await api("collections",{name:"poll"});
    const env=await api("environments",{name:"local"});
    await api("envVarMatrix",{rows:[{key:"endpoint",defaultValue:url,values:{[env.id]:""}}]},"PUT");
    const child=await api("requests",{name:"child",collectionId:col.id,url:"{{endpoint}}",method:"POST",bodyMode:"raw",bodyText:"case"});
    const c=await api("requests/"+child.id+"/cases",{name:"saved"});
    const parent=await api("requests",{name:"parent",collectionId:col.id,url,method:"GET"});
    const r=await api("send",{id:parent.id,environmentId:env.id,postScript:`
        for(let i=0;i<2;i++){
            const nested=await pm.sendRequest({requestId:"${child.id}",caseId:"${c.id}"});
            pm.test("nested",()=>{if(nested.json().body!=="case") throw Error("case")});
        }`});
    assert.equal(r.postRequests.length,2);
    assert.deepEqual(r.tests.map(t=>t.passed),[true,true]);
    const count=calls;
    const cycle=await call("send",{id:parent.id,preScript:'await pm.sendRequest("'+parent.id+'")'});
    assert.match(cycle.message,/循环/);
    assert.equal(calls,count);
});

test("environment cookies, manual headers and auto toggle",async()=>{
    const {id}=await api("environments",{name:"cookies"});
    const path="environments/"+id+"/cookies";
    await api(path,{cookieAuto:true},"PATCH");
    const send=suffix=>api("send",{environmentId:id,url:url+suffix,method:"GET",headers:[{key:"Cookie",value:"manual=1",enabled:true}]});
    await send("/set");
    const jar=await api(path);
    assert.equal(jar.cookieAuto,true);
    assert.equal(jar.cookies.length,2);
    const response=await send("");
    assert.equal(JSON.parse(response.body).headers.cookie,"manual=1; a=1; b=2");
    assert.equal(response.actualRequest.headers.cookie,"[REDACTED]");
    await api(path,{cookieAuto:false},"PATCH");
    assert.equal((await api(path)).cookieAuto,false);
    assert.equal(JSON.parse((await send("")).body).headers.cookie,"manual=1");
});

test("collection mock and Swagger preview",async()=>{
    const socket=createServer().listen(0,"127.0.0.1");
    await once(socket,"listening");
    const port=socket.address().port;
    await new Promise(resolve=>socket.close(resolve));
    const origin="http://127.0.0.1:"+port;
    const col=await api("collections",{name:"mock"});
    const spec={openapi:"3.0.0",info:{title:"Demo",version:"1.0"},paths:{"/demo":{get:{responses:{"200":{description:"OK"}}}}}};
    await api("requests",{name:"swagger",collectionId:col.id,method:"GET",url:origin+"/v3/api-docs",exampleStatus:200,exampleBody:JSON.stringify(spec)});
    await api("collections/"+col.id,{mockEnabled:true,mockPort:port},"PATCH");
    assert.deepEqual(await (await fetch(origin+"/v3/api-docs")).json(),spec);
    assert.ok((await api("import/fromUrl/preview",{url:origin})).collections.length);
    await api("collections/"+col.id,{mockEnabled:false},"PATCH");
});

test("loop with typed variables, interval, pagination and stop",async()=>{
    const col=await api("collections",{name:"loop"});
    const req=await api("requests",{name:"loop",collectionId:col.id,method:"POST",url});
    const config={requestId:req.id,caseId:null,environmentId:null,
        variables:[{name:"items",valueType:"json",value:'["a","b"]'}],
        indexRules:[{name:"i",arrayPath:"items",mode:"increment"}],
        execution:{mode:"count",count:2,intervalMs:20,onError:"stop",stopCondition:{join:"and",items:[]}},
        requestParams:{path:[],query:[],headers:[],bodyMode:"raw",bodyText:"{{items[i]}}",formItems:[],authMode:"none",auth:{}}};
    const run=await api("loop/start",{config});
    const path="loop/runs/"+run.id;
    let status;
    for(let i=0;i<60;i++){
        await new Promise(resolve=>setTimeout(resolve,40));
        status=await api(path);
        if(status.state!=="running")break;
    }
    assert.equal(status.state,"finished",JSON.stringify(status));
    assert.equal(status.succeeded,2);
    assert.equal((await api(path+"/results?page=1&pageSize=1")).total,2);
    assert.equal(JSON.parse((await api(path+"/results/2")).response.body).body,"b");
    const multipart=structuredClone(config);
    multipart.execution.count=1;
    multipart.requestParams.bodyMode="multipart";
    multipart.requestParams.formItems=[{id:"f",key:"upload",value:"",kind:"file"}];
    const form=new FormData();
    form.append("payload",JSON.stringify({config:multipart}));
    form.append("__file_f",new Blob(["loop-file-contents"]),"example.txt");
    const started=await (await request(base+"loop/start",{method:"POST",body:form})).json();
    assert.equal(started.code,200,started.message);
    const upload="loop/runs/"+started.result.id;
    for(let i=0;i<80;i++){
        await new Promise(resolve=>setTimeout(resolve,40));
        if((await api(upload)).state!=="running")break;
    }
    const result=await api(upload+"/results/1");
    assert.match(result.response?.body??"",/loop-file-contents/,JSON.stringify(result));
    config.execution.intervalMs=10000;
    const second=await api("loop/start",{config});
    await api("loop/runs/"+second.id+"/stop",{});
});

test("loadtest ends at configured count and persists metrics",async()=>{
    const item=await api("loadtests",{name:"local"});
    const path="loadtests/"+item.id;
    await api(path,{vuTarget:2,rampSeconds:0,durationSeconds:null,maxRequests:4,steps:[{kind:"manual",sortOrder:1,name:"echo",method:"GET",url}]},"PATCH");
    assert.equal((await api(path+"/start",{})).running,true);
    for(let n=0;n<60;n++){
        await new Promise(resolve=>setTimeout(resolve,50));
        if(!await api("loadtests/run/current"))break;
    }
    const reports=await api(path+"/reports");
    assert.equal(reports[0]?.status,"finished");
    assert.equal(reports[0].summary.completed,4);
    assert.equal(reports[0].summary.failed,0,JSON.stringify(reports[0].samples));
});

test("loadtest accepts 40 virtual users and saves a full step snapshot",async()=>{
    const item=await api("loadtests",{name:"concurrency"});
    const path="loadtests/"+item.id;
    await api(path,{vuTarget:40,rampSeconds:0,durationSeconds:null,maxRequests:44,steps:[{kind:"manual",sortOrder:1,name:"echo",method:"GET",url}]},"PATCH");
    const start=calls;
    await api(path+"/start",{});
    for(let n=0;n<200;n++){
        await new Promise(resolve=>setTimeout(resolve,50));
        if(!await api("loadtests/run/current"))break;
    }
    const [report]=await api(path+"/reports");
    assert.equal(report.status,"finished");
    assert.equal(report.summary.completed,44);
    assert.equal(report.summary.failed,0);
    assert.equal(calls-start,44);
    const full=await api(path+"/reports/"+report.id);
    assert.equal(full.configSnapshot.steps[0].url,url);
});

test("loadtest reuses setup variables and VU cookies without saving them to the workspace",async()=>{
    const item=await api("loadtests",{name:"setup"});
    const path="loadtests/"+item.id;
    const env=await api("environments",{name:"setup",vars:[{key:"testScope",value:"original"}]});
    const preOps=[{id:"initialize",type:"script",code:'pm.environment.set("testScope","changed");'}];
    const preRun=[{key:"step:initialize:0",source:"step",sourceId:"initialize",opIndex:0,enabled:true,frequency:"once-all"}];
    await api(path,{vuTarget:1,rampSeconds:0,durationSeconds:null,maxRequests:2,steps:[
        {kind:"manual",sortOrder:1,name:"login",method:"GET",url:url+"/set",preOps,preRun},
        {kind:"manual",sortOrder:2,name:"read",method:"GET",url:url+"/{{testScope}}",assertions:[
            {type:"jsonpath",path:"$.url",op:"eq",value:"/echo/changed"},
            {type:"jsonpath",path:"$.headers.cookie",op:"contains",value:"a=1"}
        ]}
    ]},"PATCH");
    const start=calls;
    await api(path+"/start",{environmentId:env.id});
    for(let i=0;i<80;i++){
        await new Promise(resolve=>setTimeout(resolve,50));
        if(!await api("loadtests/run/current"))break;
    }
    const [report]=await api(path+"/reports");
    assert.equal(report.status,"finished");
    assert.equal(report.summary.failed,0,JSON.stringify(report.samples));
    assert.equal(calls-start,2);
    assert.equal((await api("environments/"+env.id+"/vars")).find(x=>x.key==="testScope").value,"original");
    assert.deepEqual((await api("environments/"+env.id+"/cookies")).cookies,[]);
});

test("loop enforces CPU limit, assigns independent indexes and stops parallel work",async t=>{
    const {maxConcurrency}=await api("loop/limits");
    assert.ok(Number.isSafeInteger(maxConcurrency)&&maxConcurrency>=1);
    let active=0, peak=0, fail=false;
    const received=[];
    const target=createServer(async(req,res)=>{
        let body="";
        for await(const chunk of req)body+=chunk;
        received.push(body);
        peak=Math.max(peak,++active);
        await new Promise(resolve=>setTimeout(resolve,body==="a"?250:50));
        active--;
        res.statusCode=fail?500:200;
        res.end(body);
    });
    target.listen(0,"127.0.0.1");
    await once(target,"listening");
    t.after(()=>target.close());
    const col=await api("collections",{name:"parallel"});
    const req=await api("requests",{name:"parallel",collectionId:col.id,method:"POST",url:"http://127.0.0.1:"+target.address().port});
    const config={requestId:req.id,caseId:null,environmentId:null,
        variables:[{name:"items",valueType:"json",value:'["a","b","c","d"]'}],
        indexRules:[{name:"i",arrayPath:"items",mode:"increment"}],
        execution:{mode:"condition",count:4,intervalMs:0,onError:"stop",stopCondition:{join:"and",items:[{source:"var",key:"i",op:"gte",value:"{{items.length}}"}]}},
        requestParams:{path:[],query:[],headers:[],bodyMode:"raw",bodyText:"{{items[i]}}",formItems:[],authMode:"none",auth:{}}};
    for(const concurrency of [0,1.5,maxConcurrency+1]){
        config.execution.concurrency=concurrency;
        assert.notEqual((await call("loop/start",{config})).code,200);
    }
    const limit=config.execution.concurrency=Math.min(2,maxConcurrency);
    if(limit>1){
        const dependent=structuredClone(config);
        dependent.execution.stopCondition.items[0].key="previousResponse";
        assert.notEqual((await call("loop/start",{config:dependent})).code,200);
    }
    const start=async()=>"loop/runs/"+(await api("loop/start",{config})).id;
    async function wait(path){
        for(let n=0;n<100;n++){
            await new Promise(resolve=>setTimeout(resolve,40));
            const status=await api(path);
            if(!["running","stopping"].includes(status.state))return status;
        }
        assert.fail("loop timeout");
    }
    const path=await start();
    const status=await wait(path);
    assert.equal(status.succeeded,4,JSON.stringify(status));
    assert.equal(peak,limit);
    assert.deepEqual(received.sort(),["a","b","c","d"]);
    assert.equal((await api("loop/config")).execution.concurrency,limit);
    assert.deepEqual((await api(path+"/results")).rows.map(r=>r.variables.i),[0,1,2,3]);
    assert.equal((await api(path+"/results/1")).response.body,"a");
    fail=true;
    config.execution.mode="count";
    config.execution.intervalMs=10000;
    const interrupted=await wait(await start());
    assert.equal(interrupted.failed,1);
    config.execution.intervalMs=0;
    const failed=await wait(await start());
    assert.equal(failed.state,"error");
    assert.equal(failed.failed,limit);
    const stopped=await start();
    await api(stopped+"/stop",{});
    assert.equal((await wait(stopped)).state,"stopped");
});

test("loop evaluates full bodies before clipping, isolates script allocation failures and never retries",async t=>{
    const prefix="x".repeat(256*1024-1);
    const payload=prefix+"中文"+"z".repeat(512*1024)+"END";
    let hits=0;
    const target=createServer((req,res)=>{hits++;res.end(payload);});
    target.listen(0,"127.0.0.1");
    await once(target,"listening");
    t.after(()=>target.close());
    const {id:collectionId}=await api("collections",{name:"loop memory"});
    async function run(options){
        const req=await api("requests",{name:"memory-"+Math.random(),collectionId,method:"GET",
            url:"http://127.0.0.1:"+target.address().port,...options});
        const config={requestId:req.id,caseId:null,environmentId:null,variables:[],indexRules:[],
            execution:{mode:"count",count:1,intervalMs:0,onError:"stop",stopCondition:{join:"and",items:[]}},
            requestParams:{path:[],query:[],headers:[],bodyMode:"none",bodyText:"",formItems:[],authMode:"none",auth:{}}};
        const path="loop/runs/"+(await api("loop/start",{config})).id;
        for(let n=0;n<600;n++){
            await new Promise(resolve=>setTimeout(resolve,40));
            const status=await api(path);
            if(status.state!=="running")return api(path+"/results/1");
        }
        assert.fail("loop timeout, hits="+hits);
    }
    const rejected=await run({preScript:"new ArrayBuffer(128*1024*1024)"});
    assert.equal(rejected.state,"error");
    assert.match(rejected.error,/memory|allocation|内存|alloc|ArrayBuffer/i);
    assert.equal(hits,0);
    for(const options of [{assertions:[{type:"bodyContains",value:"END"}]},
        {postScript:'pm.test("full",()=>{if(!pm.response.text().endsWith("END"))throw Error("truncated")})'}]){
        const row=await run(options);
        assert.equal(row.state,"finished",row.error);
        assert.equal(row.assertionStatus,"passed");
        assert.equal(row.response.truncated,true);
        assert.equal(row.response.body===prefix+"\n[循环结果已截断]",true);
    }
    assert.equal(hits,2);
});

test("concurrent workspaces keep script globals, compiled sources and response data separate",async()=>{
    const origin=new URL(base).origin;
    const post=body=>({method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
    async function user(username){
        const password="test_user";
        const created=await (await request(origin+"/accounts/change",post({action:"create",username,password}))).json();
        assert.equal(created.success,true,created.message);
        const login=await (await fetch(origin+"/accounts/login",post({username,password}))).json();
        assert.equal(login.success,true,login.message);
        return async(path,body)=>{
            const opts=body?post(body):{};
            const packet=await (await fetch(base+path,{...opts,headers:{...opts.headers,"x-node-tools-account":login.result.token}})).json();
            assert.ok(packet.success,packet.message);
            return packet.result;
        };
    }
    const clients=[await user("loopAlpha"),await user("loopBeta")];
    const runs=await Promise.all(clients.map(async (call,i)=>{
        const {id:collectionId}=await call("collections",{name:"scope"});
        const {id:requestId}=await call("requests",{name:"script",collectionId,url,method:"POST",
            preScript:`
                if (globalThis.last || Object.prototype.changed) throw Error("context reused");
                globalThis.last=pm.environment.get("owner");
                Object.prototype.changed=true;
                pm.request.body.raw=globalThis.last+":"+pm.environment.get("i");
            `,
            postScript:`
                pm.test("fresh",()=>{
                    const first=pm.response.json();
                    first.body="changed";
                    if(pm.response.json().body!==globalThis.last+":"+pm.environment.get("i"))throw Error("stale response");
                });
            `});
        const config={requestId,caseId:null,environmentId:null,
            variables:[{name:"owner",valueType:"text",value:"user"+i},{name:"items",valueType:"json",value:"[1]"}],
            indexRules:[{name:"i",arrayPath:"items",mode:"increment"}],
            execution:{mode:"count",count:24,concurrency:Math.min(2,(await call("loop/limits")).maxConcurrency),
                intervalMs:0,onError:"stop",stopCondition:{join:"and",items:[]}},
            requestParams:{path:[],query:[],headers:[],bodyMode:"raw",bodyText:"test",formItems:[],authMode:"none",auth:{}}};
        return "loop/runs/"+(await call("loop/start",{config})).id;
    }));
    await Promise.all(clients.map(async(call,i)=>{
        for(let n=0;n<200;n++){
            const snapshot=await call(runs[i]);
            if(snapshot.state!=="running"){
                assert.equal(snapshot.succeeded,24,snapshot.error);
                for(const iteration of [1,12,24]){
                    const row=await call(runs[i]+"/results/"+iteration);
                    assert.equal(row.assertionStatus,"passed");
                    assert.equal(JSON.parse(row.response.body).body,"user"+i+":"+(iteration-1));
                }
                await assert.rejects(call(runs[1-i]));
                return;
            }
            await new Promise(resolve=>setTimeout(resolve,50));
        }
        assert.fail("script loop timeout");
    }));
});
