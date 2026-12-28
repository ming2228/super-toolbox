// Run with SUPER_TOOLBOX_TEST_BIN set to a standalone binary.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdtemp,mkdir,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {once} from "node:events";
import test from "node:test";
import {startStandalone} from "./standalone.mjs";

test("remote root can install AI packages and change the server directory, child cannot", async t => {
    const dir=await mkdtemp(join(tmpdir(),"toolbox-ai-"));
    const {base,service,request}=await startStandalone(dir);
    t.after(async()=>{
        if(service.exitCode===null){const end=once(service,"exit");service.kill();await end;}
        await rm(dir,{recursive:true,force:true,maxRetries:3});
    });
    const post=async(path,data,send=request,token="")=>{
        const headers={"content-type":"application/json","x-forwarded-for":"192.0.2.2"};
        if(token) headers["x-node-tools-account"]=token;
        return (await send(base+path,{method:"POST",headers,body:JSON.stringify(data)})).json();
    };
    const destination=join(dir,"dependencies");
    await mkdir(destination);
    const env="/projectRunner/environment";
    const plan=await post(env,{action:"previewStorage",path:destination});
    assert.equal(plan.code,200,plan.message);
    const settings={action:"saveStorage",path:destination,migrate:false,revision:plan.result.revision};
    assert.equal((await post(env,settings)).code,200);
    const status=await post("/ai",{action:"status"});
    assert.equal(status.code,200,status.message);
    assert.ok(status.result.path.endsWith(join("dependencies",".super-toolbox",".ai")));
    assert.deepEqual(status.result.models.map(m=>m.id),["hy18","hy7","ocr"]);
    assert.equal((await post("/ai",{action:"download",id:"../other"})).code,400);
    assert.equal((await post("/ai",{action:"status"},fetch)).code,401);
    const account={username:"child",password:randomUUID()};
    assert.equal((await post("/accounts/change",{action:"create",...account})).code,200);
    const login=await post("/accounts/login",account,fetch);
    assert.equal(login.code,200);
    assert.ok(!login.result.features.includes("ai"));
    for(const action of ["status","devices","download","load","translate","ocr","remove","unload","cancel","settings","verify"]){
        assert.equal((await post("/ai",{action,id:"ocr"},fetch,login.result.token)).code,403,action);
    }
    assert.equal((await post(env,settings,fetch,login.result.token)).code,403);
});
