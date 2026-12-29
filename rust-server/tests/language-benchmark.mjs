// Run explicitly with two comparable server builds, e.g.
// node rust-server/tests/language-benchmark.mjs /absolute/before /absolute/after
// Set TOOLBOX_BENCH_COLD=generic or aggregate to measure a complex request immediately after login.
// RSS is the standalone service, excluding the test runner and child processes.
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {execFileSync} from "node:child_process";
import {createServer as httpServer} from "node:http";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {parseCommand} from "./redis-resp.mjs";
import {startStandalone} from "./standalone.mjs";

async function run(binary,version,round){
    const dir=await mkdtemp(join(tmpdir(),"toolbox-language-"));
    const host="127.0.0.1";
    let deletes=0, hits=0, service;
    const redis=createServer(socket=>{
        let buffer=Buffer.alloc(0);
        socket.on("error",()=>socket.destroy());
        socket.on("data",chunk=>{
            buffer=Buffer.concat([buffer,chunk]);
            while(buffer.length){
                const part=parseCommand(buffer);
                if(!part)break;
                buffer=buffer.subarray(part.offset);
                if(part.parts[0].toUpperCase()==="DEL"){
                    deletes++;
                    socket.write(":1\r\n");
                }else socket.write("+OK\r\n");
            }
        });
    });
    const http=httpServer((req,res)=>{hits++;res.end("ok")});
    const result={version,round};
    try {
        for(const s of [redis,http]){s.listen(0,host);await once(s,"listening")}
        const start=performance.now();
        const server=await startStandalone(dir,{env:{...process.env,SUPER_TOOLBOX_TEST_BIN:binary}});
        service=server.service;
        result.loginMs=Math.round(performance.now()-start);
        async function rss(){
            await sleep(200);
            return Number(execFileSync("ps",["-o","rss=","-p",String(service.pid)],{encoding:"utf8"}))/1024;
        }
        async function api(path,body){
            const r=await server.request(server.base+path,{method:body?"POST":"GET",
                headers:{"content-type":"application/json","x-super-toolbox-database":"1"},
                body:JSON.stringify(body),signal:AbortSignal.timeout(30000)});
            const packet=await r.json();
            assert.equal(packet.code,200,path+" "+packet.message);
            return packet.result;
        }
        async function bench(name,path,body,check,n=10){
            const times=[];
            for(let i=0;i<=n;i++){
                const t=performance.now();
                const value=await api(path,body);
                times.push(performance.now()-t);
                check(value);
            }
            result[name+"FirstMs"]=times.shift();
            result[name+"WarmMs"]=times.sort((a,b)=>a-b)[Math.floor(n/2)];
            result[name+"RSS"]=await rss();
        }
        result.loginRSS=await rss();
        const cold=process.env.TOOLBOX_BENCH_COLD;
        if(cold){
            if(cold==="generic"){
                await bench("generic","/codeConvert/javaToDts",{sources:[{content:"class Item { java.util.Map<String, Integer> costs; }"}]},v=>{assert.match(v.dts,/Item/);assert.deepEqual(v.errors,[])},4);
            }else if(cold==="aggregate"){
                await bench("aggregate","/databaseManager/query/diagnostics",{sql:"SELECT COUNT(*) FROM orders WHERE amount > 0"},v=>assert.deepEqual(v,[]),4);
            }else throw Error("Expected generic or aggregate");
            console.log(JSON.stringify(result,(_,v)=>typeof v==="number"?+v.toFixed(3):v));
            return;
        }
        const root="/redis/connections";
        const {id}=await api(root,{name:"local",host,port:redis.address().port});
        result.profileRSS=await rss();
        await bench("redis",root+"/"+id+"/keys/delete",{key:"temporary"},()=>{},4);
        assert.equal(deletes,5);
        await bench("git","/git/repos",undefined,v=>assert.deepEqual(v,[]));
        await bench("http","/httpClient/send",{method:"GET",url:"http://127.0.0.1:"+http.address().port+"/"},v=>assert.equal(v.status,200));
        assert.equal(hits,11);
        const json_text='{"large":"'+ "a".repeat(512*1024)+'","n":9007199254740993}';
        await api("/jsonEditor/files",{id:"item",name:"item",json_text});
        await bench("json","/jsonEditor/files/item",undefined,v=>assert.equal(v.json_text,json_text));
        await bench("java","/codeConvert/javaToDts",{sources:[{content:"public class Student { public int age; }"}]},v=>assert.match(v.dts,/Student/));
        await bench("sql","/databaseManager/query/diagnostics",{sql:"SELECT 1"},v=>assert.deepEqual(v,[]),4);
        // Exercise more involved cases, including the compatibility runtime. Keep these last so the
        // compatibility VM cannot affect the earlier cold measurements.
        await bench("generic","/codeConvert/javaToDts",{sources:[{content:"class Item { java.util.Map<String, Integer> costs; }"}]},v=>{assert.match(v.dts,/Item/);assert.deepEqual(v.errors,[])},4);
        await bench("join","/databaseManager/query/diagnostics",{sql:"SELECT a.id FROM a JOIN b ON a.id=b.id"},v=>assert.deepEqual(v,[]),4);
        await bench("aggregate","/databaseManager/query/diagnostics",{sql:"SELECT COUNT(*) FROM orders WHERE amount > 0"},v=>assert.deepEqual(v,[]),4);
        console.log(JSON.stringify(result,(_,v)=>typeof v==="number"?+v.toFixed(3):v));
    }finally{
        if(service && service.exitCode===null&&!service.signalCode){
            const done=once(service,"exit");service.kill();await done;
        }
        redis.close();http.close();
        await rm(dir,{recursive:true,force:true});
    }
}
if(process.argv.length===4){
    const versions=process.argv.slice(2).map((file,i)=>[file,i?"after":"before"]);
    for(let i=1;i<=3;i++){
        for(const [file,version] of versions)await run(file,version,i);
        versions.reverse();
    }
}
