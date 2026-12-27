import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {setTimeout as wait} from "node:timers/promises";
import mysql from "../storage/databases.js";
import {workbench,expireSessions} from "../storage/workbench.js";

// Stand in for the vault and wire protocol. Use the real scheduler-facing
// connection wrapper, task state transitions, SQL execution and page cache.
function fixture(t){
    const calls=[];
    let pending,blocked=false;
    globalThis.host={
        uuid:randomUUID,bytes:Buffer.byteLength,
        database(op,raw){
            const input=JSON.parse(raw);
            calls.push(op);
            switch(op){
                case "mysqlOpen":pending={value:null};break;
                case "mysqlQuery":
                    assert.equal(input.cacheBytes,4*1024*1024);
                    pending={value:[[["123"]],[{name:"x"}],input.sql==="large",input.sql==="large"?0:input.cacheBytes-7]};
                    blocked=input.sql==="blocked";
                    break;
                case "mysqlStop":blocked=false;pending={error:"查询已停止"};break;
                case "mysqlPoll":
                    if(blocked)return '{"value":null}';
                    if(pending.error)return JSON.stringify(pending);
                    return JSON.stringify({value:pending});
                case "close":break;
                default:throw Error(op);
            }
            return '{"value":null}';
        }
    };
    t.after(()=>{expireSessions();delete globalThis.host;});
    const bench={...workbench,async execute(s,...args){
        if(!s.conn){
            s.cfg={};
            s.conn=await mysql.createConnection({},s.task);
        }
        return workbench.execute(s,...args);
    }};
    const start=(sql,taskId="task",existingSession=false,verify=()=>{})=>
        bench.query("db","owner",sql,undefined,{taskId,existingSession,verify,
            prepare:async()=>[{sql,summary:sql}]});
    const task=(action="status",id="task")=>bench.task("db","owner",id,action);
    return {bench,start,task,calls};
}
async function until(check){
    for(let i=0;i<100;i++){
        if(check())return;
        await wait(10);
    }
    assert.fail("等待任务状态超时");
}

test("异步执行复用分页结果，同会话新任务取代旧任务",async t=>{
    const {bench,start,task}=fixture(t);
    assert.equal((await start("SELECT 123")).status,"running");
    assert.throws(()=>task("result"),/尚未成功/);
    await until(()=>task().status==="completed");
    assert.equal(task("stop").status,"completed");
    assert.equal(task().results,undefined);
    const result=task("result");
    assert.deepEqual(result.results[0].rows,[["123"]]);
    assert.deepEqual(bench.page("db","owner",result.batchId,0,1,1).rows,[["123"]]);
    await start("SELECT 123","next",true);
    assert.throws(()=>task("stop"),/不存在/);
    await until(()=>task("status","next").status==="completed");
});

test("拒绝跨密钥、跨连接及错误任务停止，重复停止只中断一次",async t=>{
    const {bench,start,task,calls}=fixture(t);
    await start("blocked");
    await until(()=>calls.includes("mysqlQuery"));
    await assert.rejects(start("other","other",true),/正在查询/);
    for(const action of ["stop","status","result"]){
        assert.throws(()=>bench.task("db","other","task",action),/不存在/);
        assert.throws(()=>bench.task("other","owner","task",action),/不存在/);
        assert.throws(()=>task(action,"other"),/不存在/);
    }
    assert.equal(task("stop").status,"stopping");
    assert.equal(task("stop").status,"stopping");
    await until(()=>task().status==="stopped");
    assert.equal(calls.filter(op=>op==="mysqlStop").length,1);
    assert.throws(()=>task("result"),/已停止/);
    await assert.rejects(start("other","other",true),/已关闭/);
});

test("建连期间停止和权限撤回都阻止后续语句",async t=>{
    const {start,task,calls}=fixture(t);
    await start("SELECT 123");
    task("stop");
    await until(()=>task().status==="stopped");
    expireSessions();
    let revoked=false;
    await start("SELECT 123","task",false,()=>{if(revoked)throw Error("权限已变更");});
    revoked=true;
    await until(()=>task().status==="failed");
    assert.match(task().error,/权限已变更/);
    assert.ok(!calls.includes("mysqlQuery"));
});

test("持续轮询的长查询可运行超过三十秒，失联十分钟后自动停止",async t=>{
    const {start,task,calls}=fixture(t);
    let now=Date.now();
    t.mock.method(Date,"now",()=>now);
    await start("blocked");
    now+=31000;
    await until(()=>calls.includes("mysqlQuery"));
    for(let i=0;i<3;i++){
        now+=500000;
        await wait(50);
        assert.equal(task().status,"running");
    }
    now+=600001;
    await until(()=>calls.includes("mysqlStop"));
    await until(()=>task().status==="stopped");
});

test("Rust 流式缓存标记截断时，仍可分页并阻止不完整导出",async t=>{
    const {bench,start,task}=fixture(t);
    await start("large");
    await until(()=>task().status==="completed");
    const result=task("result");
    assert.equal(result.results[0].truncated,true);
    assert.deepEqual(bench.page("db","owner",result.batchId,0,1,1).rows,[["123"]]);
    assert.throws(()=>bench.exportResult("db","owner",result.batchId,0),/缓存上限/);
});

test("分页不能恢复过期任务、导出或会话",async t=>{
    const {bench,start,task,calls}=fixture(t);
    let now=Date.now();
    t.mock.method(Date,"now",()=>now);
    await start("SELECT 123");
    await until(()=>task().status==="completed");
    const {batchId}=task("result");
    now+=600000;
    assert.throws(()=>bench.page("db","owner",batchId,0,1,1),/不存在/);
    assert.throws(()=>task(),/不存在/);
    assert.throws(()=>bench.exportResult("db","owner",batchId,0),/不存在/);
    await assert.rejects(start("SELECT 123","next",true),/失效/);
    assert.equal(calls.filter(op=>op==="close").length,1);
});

test("失败任务只保留有限状态，不占用活动会话配额",async t=>{
    const {bench}=fixture(t);
    const fail=async key=>{
        await bench.query("db",key,"",undefined,{taskId:key,verify(){throw Error("建连失败");}});
        await until(()=>bench.task("db",key,key,"status").status==="failed");
    };
    for(let i=0;i<65;i++)await fail(String(i));
    assert.throws(()=>bench.task("db","0","0","status"),/不存在/);
    assert.equal(bench.task("db","64","64","status").error,"建连失败");
    for(let i=0;i<12;i++){
        const key="active"+i;
        await bench.query("db",key,"",undefined,{taskId:key,verify(){},prepare:async()=>[]});
        await until(()=>bench.task("db",key,key,"status").status==="completed");
    }
    await assert.rejects(fail("extra"),/会话过多/);
    bench.release("db","64");
    assert.throws(()=>bench.task("db","64","64","status"),/不存在/);
});
