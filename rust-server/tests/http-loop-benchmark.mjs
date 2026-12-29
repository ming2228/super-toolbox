// macOS: LOOP_BENCH_ROUNDS=3 node rust-server/tests/http-loop-benchmark.mjs /path/before /path/after
// One JSON record per isolated run. CPU and sampled RSS are for the standalone process only.
// HTTP socket counters include headers on the mock endpoint, excluding control API calls.
import assert from "node:assert/strict";
import {channel} from "node:diagnostics_channel";
import {execFile} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {promisify} from "node:util";
import {startStandalone} from "./standalone.mjs";

const exec=promisify(execFile);
const binaries=process.argv.slice(2);
const rounds=Number(process.env.LOOP_BENCH_ROUNDS??1);
assert.ok(binaries.length>0,"Provide at least one standalone binary");
assert.ok(Number.isSafeInteger(rounds)&&rounds>0);
const concurrency=Number(process.env.LOOP_BENCH_CONCURRENCY??4),count=Number(process.env.LOOP_BENCH_COUNT??100);
assert.ok(Number.isInteger(concurrency)&&concurrency>=1&&Number.isInteger(count)&&count>=concurrency);
const selected=process.env.LOOP_BENCH_CASES?.split(",");
const scenarios=[
    {name:"template"},
    {name:"scripts",script:true},
    {name:"collection",siblings:100},
    {name:"array",items:1000},
    {name:"response",responseBytes:192*1024},
    {name:"compute",script:true,compute:true},
    {name:"status",script:true,responseBytes:192*1024},
    {name:"read",script:true,responseBytes:192*1024,read:true}
].filter((s,i)=>selected?selected.includes(s.name):i<5);
assert.ok(scenarios.length && (!selected || selected.length===scenarios.length));

async function sample(pid){
    const {stdout}=await exec("ps",["-p",String(pid),"-o","time=,rss="]);
    const [time,rss]=stdout.trim().split(/\s+/);
    const seconds=time.split(":").reduce((sum,n)=>sum*60+Number(n),0);
    assert.ok(Number.isFinite(seconds)&&Number(rss)>0,stdout);
    return {cpuMs:Math.round(seconds*1000),rssMiB:Number(rss)/1024};
}

// Optional warm runs keep one isolated account per binary across rounds.
const warm=process.env.LOOP_BENCH_REUSE==="1";
const instances=new Map();
async function dispose({service,dir}){
    if(service&&service.exitCode===null&&service.signalCode===null){
        const done=once(service,"exit");
        service.kill();
        await done;
    }
    await rm(dir,{recursive:true,force:true,maxRetries:5});
}
async function measure(binary,round,{name,script=false,siblings=0,items=count,responseBytes=64,compute=false,read=false}){
    const dir=instances.get(binary)?.dir??await mkdtemp(join(tmpdir(),"toolbox-loop-"));
    const received=[],sockets=new Set(),control=new Map();
    const onSend=({socket,request})=>{
        if(request.path.startsWith("/httpClient/loop/")&&!control.has(socket))
            control.set(socket,socket.bytesRead+socket.bytesWritten);
    };
    const sent=channel("undici:client:sendHeaders");
    const payload=Buffer.alloc(responseBytes,120);
    let service,active=0,peak=0,release;
    // Hold only the first batch until all four requests actually overlap.
    const firstBatch=new Promise(resolve=>{release=resolve});
    const mock=createServer(async(req,res)=>{
        peak=Math.max(peak,++active);
        let body="";
        for await(const chunk of req)body+=chunk;
        received.push(body);
        if(received.length===concurrency)release();
        await firstBatch;
        active--;
        res.setHeader("content-type","text/plain");
        res.end(payload);
    });
    mock.on("connection",socket=>sockets.add(socket));
    try{
        mock.listen(0,"127.0.0.1");
        await once(mock,"listening");
        const url="http://127.0.0.1:"+mock.address().port+"/bench";
        const server=instances.get(binary)?.server??await startStandalone(dir,{env:{...process.env,SUPER_TOOLBOX_TEST_BIN:binary,NO_PROXY:"*"}});
        service=server.service;
        if(warm)instances.set(binary,{service,dir,server});
        async function api(path,body){
            const response=await server.request(server.base+"/httpClient/"+path,{
                method:body?"POST":"GET",headers:{"content-type":"application/json"},
                body:JSON.stringify(body),signal:AbortSignal.timeout(30000)
            });
            const packet=await response.json();
            assert.equal(packet.code,200,path+" "+packet.message);
            return packet.result;
        }
        assert.ok((await api("loop/limits")).maxConcurrency>=concurrency,"concurrency exceeds server limit");
        const {id:collectionId}=await api("collections",{name:warm?name+"-"+round:name});
        for(let i=0;i<siblings;i++){
            await api("requests",{collectionId,name:"extra-"+i,url,method:"POST",bodyMode:"raw",bodyText:"x".repeat(1024)});
        }
        const scripts=script?{
            preScript:'pm.request.body.raw+=":script"',
            postScript:'pm.test("status",()=>{if(pm.response.code!==200)throw Error("unexpected status")})'
        }:{};
        if(compute){
            scripts.preScript+=';const xs=Array.from({length:256},(_,i)=>i%11);let n=0;for(let j=0;j<60;j++)n+=xs.reduce((sum,v)=>sum+v,0);pm.environment.set("sum",String(n))';
            scripts.postScript+=';pm.test("sum",()=>{if(pm.environment.get("sum")!=="76080")throw Error("wrong sum")})';
        }
        if(read)scripts.postScript+=';pm.test("full",()=>{if(pm.response.text().length!==196608||pm.response.text().at(-1)!=="x")throw Error("short body")})';
        const {id:requestId}=await api("requests",{name,collectionId,method:"POST",url,...scripts});
        const list=Array.from({length:items},(_,i)=>"item-"+i);
        const config={requestId,caseId:null,environmentId:null,
            variables:[{name:"list",valueType:"json",value:JSON.stringify(list)}],
            indexRules:[{name:"i",arrayPath:"list",mode:"increment"}],
            execution:{mode:"count",count,concurrency,intervalMs:0,onError:"stop",stopCondition:{join:"and",items:[]}},
            requestParams:{path:[],query:[],headers:[],bodyMode:"raw",bodyText:"{{list[i]}}",formItems:[],authMode:"none",auth:{}}};
        const before=await sample(service.pid);
        let peakMiB=before.rssMiB,status,after,samples=0;
        sent.subscribe(onSend);
        const start=performance.now();
        const {id}=await api("loop/start",{config});
        const path="loop/runs/"+id;
        do{
            assert.ok(performance.now()-start<180000,"loop timeout");
            await sleep(25);
            status=await api(path);
            after=await sample(service.pid);
            samples++;
            peakMiB=Math.max(peakMiB,after.rssMiB);
        }while(status.state==="running");
        const wallMs=Math.round(performance.now()-start);
        const loopMs=status.finishedAt-status.startedAt;
        const controlBytes=[...control].reduce((total,[s,n])=>total+s.bytesRead+s.bytesWritten-n,0);
        assert.ok(controlBytes>0,"missing control socket counters");
        assert.equal(status.state,"finished",status.error??status.state);
        assert.equal(status.succeeded,count);
        assert.equal(status.resultCount,count);
        assert.equal(peak,concurrency);
        assert.deepEqual(received.sort(),list.slice(0,count).map(v=>script?v+":script":v).sort());
        for(let offset=0;offset<count;offset+=100){
            const page=await api(path+"/results?page="+(1+offset/100)+"&pageSize=100");
            assert.equal(page.rows.length,Math.min(100,count-offset));
            page.rows.forEach((row,i)=>{
                assert.equal(row.iteration,offset+i+1);
                assert.equal(row.state,"finished");
                if(script)assert.equal(row.assertionStatus,"passed");
            });
        }
        const last=await api(path+"/results/"+count);
        assert.equal(last.response.body,payload.toString());
        const bytes=key=>[...sockets].reduce((sum,s)=>sum+s[key],0);
        console.log(JSON.stringify({binary,round,name,warm,slots:process.env.SUPER_TOOLBOX_HTTP_SCRIPT_SLOTS,items,siblings,responseBytes,requests:received.length,
            succeeded:status.succeeded,peak,loopMs,wallMs,rps:+(1000*count/loopMs).toFixed(2),
            cpuMs:after.cpuMs-before.cpuMs,samples,baselineMiB:before.rssMiB,peakMiB,endMiB:after.rssMiB,
            controlRequests:samples+1,controlBytes,
            requestBytes:bytes("bytesRead"),responseWireBytes:bytes("bytesWritten"),connections:sockets.size}));
    }finally{
        sent.unsubscribe(onSend);
        release();
        mock.close();
        mock.closeAllConnections();
        if(!instances.has(binary))await dispose({service,dir});
    }
}

try{
    for(let round=1;round<=rounds;round++){
        for(const scenario of scenarios){
            for(const binary of round%2?binaries:[...binaries].reverse())await measure(binary,round,scenario);
        }
    }
}finally{
    await Promise.all([...instances.values()].map(dispose));
}
