// macOS: node rust-server/tests/http-script-soak.mjs /path/to/binary [seconds=1800]
// One JSON record per line. Hold the last four requests in flight for a real manual stop.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {channel} from "node:diagnostics_channel";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {startStandalone} from "./standalone.mjs";

const binary=process.argv[2],seconds=Number(process.argv[3]??1800);
assert.ok(binary&&Number.isSafeInteger(seconds)&&seconds>0);
const hz=Number(process.env.LOOP_SOAK_HZ??1);
assert.ok(Number.isInteger(hz)&&hz>=1&&hz<=20);
// Repeat within one service to catch retained workers and caches across stops.
const cycles=Number(process.env.LOOP_SOAK_CYCLES??1);
assert.ok(Number.isSafeInteger(cycles)&&cycles>=1);
const batches=seconds*hz;
const concurrency=4,count=batches*concurrency,total=count+concurrency;
const payload=JSON.stringify({ok:true,values:[2,3,5,7,11,13]});
const input=Array.from({length:128},(_,i)=>(i*17)%101);
const expected=JSON.stringify(input.map(x=>x*x+3).filter(x=>x%2).sort((a,b)=>a-b));
const heavy=process.env.LOOP_SOAK_COMPUTE==="1";
const compute=heavy?`
    let n=0;
    for(let k=0;k<2048;k++)n+=values.data.reduce((sum,x)=>sum+x,0);
    if(n!==${input.reduce((a,b)=>a+b,0)*2048})throw Error("incorrect sum");
`:"";
const preScript=`
    const values=JSON.parse(pm.request.body.raw);
    ${compute}pm.request.headers.add({key:"x-index",value:String(values.index).padStart(10,"0")});
    const result=values.data.map(x=>x*x+3).filter(x=>x%2).sort((a,b)=>a-b);
    pm.environment.set("computed",JSON.stringify(result));
    pm.request.body.raw=pm.environment.get("computed");
`;
const postScript=`
    const res=pm.response.json();
    pm.test("response",()=>{
        if(pm.response.code!==200 || !res.ok || res.values.reduce((a,b)=>a+b,0)!==41)throw Error("response");
    });
    pm.test("computed",()=>{
        if(pm.environment.get("computed")!==pm.request.body.raw)throw Error("variable");
    });
`;

function sample(pid){
    const [time,rss]=execFileSync("ps",["-p",String(pid),"-o","time=,rss="],{encoding:"utf8"}).trim().split(/\s+/);
    const cpuMs=Math.round(time.split(":").reduce((sum,v)=>sum*60+Number(v),0)*1000);
    assert.ok(Number.isFinite(cpuMs)&&Number(rss)>0);
    return {cpuMs,rssMiB:Number(rss)/1024};
}

const sockets=new Set(),control=new Map(),seen=new Set(),pending=[];
let controlRequests=0,service,invalid=0;
const sent=channel("undici:client:sendHeaders");
function onSend({socket,request}){
    if(!request.path.startsWith("/httpClient/loop/"))return;
    controlRequests++;
    if(!control.has(socket))control.set(socket,{read:socket.bytesRead,written:socket.bytesWritten});
}
function traffic(){
    let controlRead=0,controlWritten=0,requestBytes=0,responseBytes=0;
    for(const [s,start] of control){
        controlRead+=s.bytesRead-start.read;
        controlWritten+=s.bytesWritten-start.written;
    }
    for(const s of sockets){
        requestBytes+=s.bytesRead;
        responseBytes+=s.bytesWritten;
    }
    return {controlRequests,controlRead,controlWritten,requestBytes,responseBytes,connections:sockets.size};
}
const mock=createServer(async(req,res)=>{
    let body="";
    for await(const chunk of req)body+=chunk;
    const index=Number(req.headers["x-index"]);
    if(!Number.isInteger(index)||index<0||index>=total||seen.has(index)||body!==expected)invalid++;
    seen.add(index);
    pending.push(res);
});
const dir=await mkdtemp(join(tmpdir(),"toolbox-soak-"));
try{
    mock.on("connection",s=>sockets.add(s));
    mock.listen(0,"127.0.0.1");
    await once(mock,"listening");
    const url="http://127.0.0.1:"+mock.address().port+"/soak";
    const server=await startStandalone(dir,{env:{...process.env,SUPER_TOOLBOX_TEST_BIN:binary,NO_PROXY:"*"}});
    service=server.service;
    async function api(path,body){
        const response=await server.request(server.base+"/httpClient/"+path,{
            method:body?"POST":"GET",headers:{"content-type":"application/json"},
            body:JSON.stringify(body),signal:AbortSignal.timeout(30000)
        });
        const packet=await response.json();
        assert.equal(packet.code,200,path+" "+packet.message);
        return packet.result;
    }
    assert.ok((await api("loop/limits")).maxConcurrency>=concurrency);
    const {id:collectionId}=await api("collections",{name:"soak"});
    const {id:requestId}=await api("requests",{name:"soak",collectionId,method:"POST",url,preScript,postScript});
    const config={requestId,caseId:null,environmentId:null,
        variables:[{name:"items",valueType:"json",value:"[0]"}],
        indexRules:[{name:"i",arrayPath:"items",mode:"increment"}],
        execution:{mode:"count",count:total,concurrency,intervalMs:0,onError:"stop",stopCondition:{join:"and",items:[]}},
        requestParams:{path:[],query:[],headers:[],bodyMode:"raw",bodyText:'{"index":{{i}},"data":'+JSON.stringify(input)+'}',formItems:[],authMode:"none",auth:{}}};
    sent.subscribe(onSend);
    for(let cycle=1;cycle<=cycles;cycle++){
        seen.clear();
        const initial=traffic();
        const baseline=sample(service.pid);
        let peakMiB=baseline.rssMiB;
        const start=performance.now();
        function record(phase,extra={}){
            const {rssMiB,cpuMs}=sample(service.pid);
            peakMiB=Math.max(peakMiB,rssMiB);
            const bytes=traffic();
            for(const key in bytes)bytes[key]-=initial[key];
            console.log(JSON.stringify({phase,cycle,wallMs:Math.round(performance.now()-start),cpuMs:cpuMs-baseline.cpuMs,
                rssMiB,peakMiB,requests:seen.size,...bytes,...extra}));
        }
        record("start",{binary,seconds,hz,heavy,concurrency,pid:service.pid,time:new Date().toISOString()});
        const path="loop/runs/"+(await api("loop/start",{config})).id;
        for(let batch=0;batch<=batches;batch++){
            const deadline=start+batch*1000/hz+15000;
            while(pending.length<concurrency){
                if(performance.now()>deadline)assert.fail("batch timeout "+JSON.stringify(await api(path)));
                await sleep(10);
            }
            assert.equal(invalid,0,"unexpected request body or repeated index");
            assert.equal(pending.length,concurrency);
            if(batch===batches)break;
            if(batch&&batch%(5*hz)===0)record("running",{batch});
            await sleep(Math.max(0,start+(batch+1)*1000/hz-performance.now()));
            for(const res of pending.splice(0)){
                res.setHeader("content-type","application/json");
                res.end(payload);
            }
        }
        record("stopping",{batch:batches});
        await api(path+"/stop",{});
        let status;
        do{
            await sleep(25);
            status=await api(path);
            assert.ok(performance.now()<start+seconds*1000+60000);
        }while(status.state==="stopping");
        const stopped=performance.now();
        record("stopped",{state:status.state,succeeded:status.succeeded,failed:status.failed,resultCount:status.resultCount});
        assert.equal(status.stopReason,"manual");
        assert.equal(status.state,"stopped");
        assert.equal(status.succeeded,count);
        assert.equal(status.failed,0);
        assert.equal(status.resultCount,total);
        assert.ok(traffic().controlRead>0&&traffic().controlWritten>0);
        for(const delay of seconds<60?[5]:[5,30,60]){
            await sleep(Math.max(0,stopped+delay*1000-performance.now()));
            record("idle",{delay});
        }
        // Fetch results only after idle sampling to isolate verification overhead.
        for(let offset=0;offset<total;offset+=100){
            const page=await api(path+"/results?page="+(1+offset/100)+"&pageSize=100");
            assert.equal(page.rows.length,Math.min(100,total-offset));
            page.rows.forEach((row,i)=>{
                const n=offset+i;
                assert.equal(row.iteration,n+1);
                assert.equal(row.variables.i,n);
                assert.equal(row.state,n<count?"finished":"stopped");
                if(n<count)assert.equal(row.assertionStatus,"passed");
            });
        }
        for(const n of [1,count]){
            const {response}=await api(path+"/results/"+n);
            assert.equal(response.body,payload);
            assert.equal(response.tests.length,2);
        }
        assert.equal(invalid,0);
        assert.equal(seen.size,total);
        assert.equal(pending.length,concurrency);
        record("verified",{succeeded:count,cancelled:concurrency});
        for(const res of pending.splice(0))res.destroy();
    }
}finally{
    sent.unsubscribe(onSend);
    mock.close();
    mock.closeAllConnections();
    if(service&&service.exitCode===null&&service.signalCode===null){
        const done=once(service,"exit");
        service.kill();
        await done;
    }
    await rm(dir,{recursive:true,force:true,maxRetries:5});
}
