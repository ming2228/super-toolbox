import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdtemp,rm,stat} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {startStandalone} from "./standalone.mjs";

test("HTTP loop keeps paginated results and typed variables across restart",async()=>{
    const list=Array.from({length:341},(_,i)=>({id:i+1,name:"item-"+(i+1)}));
    const padding="x".repeat(64*1024);
    const count=Number(process.env.LOOP_TEST_COUNT??list.length);
    assert.ok(Number.isInteger(count)&&count>=1&&count<=list.length,"LOOP_TEST_COUNT must be 1..341");
    const dir=await mkdtemp(join(tmpdir(),"rust-loop-"));
    const password=randomUUID();
    let server,calls=0;
    const echo=createServer(async(req,res)=>{
        calls++;
        let body="";
        for await(const chunk of req)body+=chunk;
        res.setHeader("content-type","application/json");
        res.end(JSON.stringify({body,padding}));
    });
    async function stop(){
        if(!server||server.service.exitCode!==null||server.service.signalCode!==null)return;
        const done=once(server.service,"exit");
        server.service.kill();
        await done;
    }
    async function api(path,body){
        const response=await server.request(server.base+"/httpClient/"+path,{
            method:body?"POST":"GET",headers:{"content-type":"application/json"},
            body:JSON.stringify(body),signal:AbortSignal.timeout(15000)
        });
        const packet=await response.json();
        assert.equal(packet.code,200,path);
        return packet.result;
    }
    try{
        echo.listen(0,"127.0.0.1");
        await once(echo,"listening");
        server=await startStandalone(dir,{password});
        const collection=await api("collections",{name:"loop"});
        const url="http://127.0.0.1:"+echo.address().port+"/echo";
        const request=await api("requests",{name:"loop",collectionId:collection.id,method:"POST",url});
        const config={requestId:request.id,caseId:null,environmentId:null,
            variables:[{name:"list",valueType:"json",value:JSON.stringify(list)}],
            indexRules:[{name:"i",arrayPath:"list",mode:"increment"}],
            execution:{mode:"count",count,intervalMs:0,onError:"stop",stopCondition:{join:"and",items:[]}},
            requestParams:{path:[],query:[],headers:[],bodyMode:"raw",bodyText:"{{list[i].name}}",formItems:[],authMode:"none",auth:{}}};
        const run=await api("loop/start",{config});
        const path="loop/runs/"+run.id;
        const deadline=Date.now()+180000;
        let status;
        do{
            await delay(100);
            status=await api(path);
        }while(status.state==="running"&&Date.now()<deadline);
        assert.equal(status.state,"finished",status.error ?? status.state);
        assert.equal(status.succeeded,count);
        assert.ok((await stat(join(dir,"data","temp_data.db"))).size>0);

        async function checkResults(){
            const current=await api("loop/current?"+new URLSearchParams({requestId:request.id,caseId:""}));
            assert.equal(current?.id,run.id);
            assert.equal(current.state,"finished");
            assert.equal(current.resultCount,count);
            assert.deepEqual(await api(path+"/results?iterations=1&page=1&pageSize=1"),{runId:run.id,total:count,gaps:[]});
            const pageSize=Math.min(20,Math.max(1,count-1));
            for(let offset=0;offset<count;offset+=pageSize){
                const page=await api(path+"/results?page="+(offset/pageSize+1)+"&pageSize="+pageSize);
                assert.equal(page.total,count);
                assert.equal(typeof page.rows[0].variables.list,"string");
                assert.equal("response" in page.rows[0],false);
                assert.deepEqual(page.rows.map(row=>row.iteration),list.slice(offset,Math.min(count,offset+pageSize)).map(item=>item.id));
            }
            for(const iteration of new Set([1,count])){
                const detail=await api(path+"/results/"+iteration);
                assert.equal(detail.iteration,iteration);
                const body=await api(path+"/results/"+iteration+"?bodyOnly=1");
                assert.deepEqual(body,{iteration,state:detail.state,truncated:detail.truncated,
                    partialResponse:{body:detail.response.body,truncated:detail.response.truncated}});
                assert.equal(detail.variables.i,iteration-1);
                assert.deepEqual(detail.variables.list,list);
                assert.deepEqual(detail.postVariables.list,list);
                assert.equal(JSON.parse(detail.response.body).body,list[iteration-1].name);
            }
            assert.equal(calls,count);
        }
        await checkResults();
        await stop();
        const db=new DatabaseSync(join(dir,"data","temp_data.db"),{readOnly:true});
        try{
            assert.equal(db.prepare("SELECT count(*) AS n FROM loop_result WHERE run_id=?").get(run.id).n,count);
            const stored=db.prepare("SELECT summary_enc,detail_enc FROM loop_result WHERE run_id=? AND iteration=1").get(run.id);
            assert.ok(!stored.detail_enc.includes("item-1") && !stored.summary_enc.includes("item-1"));
            assert.ok(stored.summary_enc.length<stored.detail_enc.length);
            const input=db.prepare("SELECT variables_enc FROM loop_input WHERE run_id=?").get(run.id);
            assert.ok(input && !input.variables_enc.includes("item-1"));
            assert.ok(stored.detail_enc.length < 105000, "detail must not duplicate the input array");
        }finally{db.close();}
        server=await startStandalone(dir,{password,restart:true});
        await checkResults();
    }finally{
        echo.close();
        await stop();
        await rm(dir,{recursive:true,force:true,maxRetries:5});
    }
});

for(const cancel of [false,true])test("HTTP loop stops on deferred commit failure "+(cancel?"during manual stop":"without replay"),async t=>{
    const dir=await mkdtemp(join(tmpdir(),"loop-commit-"));
    const password=randomUUID();
    const sent=[];
    const echo=createServer(async(req,res)=>{
        let body="";
        for await(const part of req)body+=part;
        sent.push(body);
        if(cancel && sent.length===2)return; // hold the second response until stop
        res.end("ok");
    });
    let server;
    async function stop(){
        if(!server||server.service.exitCode!==null||server.service.signalCode!==null)return;
        const exit=once(server.service,"exit");
        server.service.kill();
        await exit;
    }
    t.after(async()=>{
        await stop();
        echo.close();
        echo.closeAllConnections();
        await rm(dir,{recursive:true,force:true,maxRetries:5});
    });
    echo.listen(0,"127.0.0.1");
    await once(echo,"listening");
    async function api(path,body){
        const response=await server.request(server.base+"/httpClient/"+path,{
            method:body?"POST":"GET",headers:{"content-type":"application/json"},
            body:JSON.stringify(body),signal:AbortSignal.timeout(15000)
        });
        const packet=await response.json();
        assert.equal(packet.code,200,path+" "+packet.message);
        return packet.result;
    }
    server=await startStandalone(dir,{password});
    const collection=await api("collections",{name:"commit"});
    const request=await api("requests",{name:"commit",collectionId:collection.id,method:"POST",
        url:"http://127.0.0.1:"+echo.address().port+"/echo"});
    const config={requestId:request.id,caseId:null,environmentId:null,
        variables:[{name:"list",valueType:"json",value:'["one","two","three"]'}],
        indexRules:[{name:"i",arrayPath:"list",mode:"increment"}],
        execution:{mode:"count",count:3,intervalMs:0,onError:"stop",stopCondition:{join:"and",items:[]}},
        requestParams:{path:[],query:[],headers:[],bodyMode:"raw",bodyText:"{{list[i]}}",formItems:[],authMode:"none",auth:{}}};
    const path=join(dir,"data","temp_data.db");
    const db=new DatabaseSync(path);
    try{
        db.exec(`CREATE TABLE fault(id TEXT REFERENCES loop_run(id) DEFERRABLE INITIALLY DEFERRED);
            CREATE TRIGGER fail_commit AFTER INSERT ON loop_result WHEN NEW.iteration=2
            BEGIN INSERT INTO fault VALUES('missing'); END;`);
    }finally{db.close();}
    async function run(stopSecond=false){
        const {id}=await api("loop/start",{config});
        const deadline=Date.now()+10000;
        if(stopSecond){
            while(sent.length<2 && Date.now()<deadline)await delay(10);
            assert.equal(sent.length,2);
            await api("loop/runs/"+id+"/stop",{});
        }
        let status;
        do{
            await delay(40);
            status=await api("loop/runs/"+id);
        }while(["running","stopping"].includes(status.state)&&Date.now()<deadline);
        return status;
    }
    const failed=await run(cancel);
    async function verify(){
        const url="loop/runs/"+failed.id;
        const status=await api(url);
        assert.match(status.error??"",/循环结果保存失败/);
        const page=await api(url+"/results?page=1&pageSize=20");
        assert.deepEqual([status.state,status.resultCount,status.completed,page.total,page.rows.map(r=>r.iteration),sent],
            ["error",1,1,1,[1],["one","two"]]);
        assert.deepEqual(await api(url+"/results?iterations=1"),{runId:failed.id,total:1,gaps:[]});
    }
    await verify();
    await stop();
    const check=new DatabaseSync(path);
    try{
        assert.equal(check.prepare("SELECT count(*) n FROM loop_result").get().n,1);
        check.exec("DROP TRIGGER fail_commit; DROP TABLE fault");
    }finally{check.close();}
    server=await startStandalone(dir,{password,restart:true});
    await verify();
    const next=await run();
    assert.equal(next.state,"finished");
    assert.equal(next.resultCount,3);
    assert.deepEqual(sent,["one","two","one","two","three"]);
});
