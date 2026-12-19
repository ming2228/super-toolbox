import {randomUUID,createHash} from "node:crypto";
import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {readFileSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import {runInNewContext} from "node:vm";

// Exercise the actual storage bundle against isolated in-memory workspaces.
async function workspace(t,source){
    const db=new DatabaseSync(":memory:");
    t.after(()=>db.close());
    const context={host:{
        userDataKey:()=>"1".repeat(64),
        uuid:randomUUID,
        crypto:(op,value)=>JSON.stringify({value:op==="hash"?createHash("sha256").update(value).digest("hex"):value}),
        redis(_,command,params){
            if(command==="connect"){
                const options=JSON.parse(params);
                assert.equal(options.password,"fixture");
                assert.equal(options.db,3);
            }
            return JSON.stringify({value:command==="type"?"none":1});
        },
        sql(op,sql,params){
            const value=op==="exec"?db.exec(sql):db.prepare(sql)[op](...JSON.parse(params));
            return JSON.stringify({value});
        }
    }};
    runInNewContext(source,context);
    await context.initialize();
    return async packet=>{
        const headers={"x-node-tools-database":"1"};
        return JSON.parse(await context.dispatch(JSON.stringify({method:"GET",headers,query:{},...packet}))).response;
    };
}

test("only the current grant unlocks the selected connection",async t=>{
    const dir=mkdtempSync(join(tmpdir(),"storage-share-"));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    execFileSync(process.execPath,[fileURLToPath(new URL("../build.mjs",import.meta.url)),join(dir,"http.js")]);
    const source=readFileSync(join(dir,"storage.js"),"utf8");
    const owner=await workspace(t,source);
    const guest=await workspace(t,source);
    const connectionId="share-one";
    for(const [kind,path,fields] of [
        ["mysql","databaseManager/connections",{host:"localhost",port:3306,user:"demo",password:"fixture",settings:{readOnly:true}}],
        ["redis","redis/connections",{host:"localhost",port:6379,password:"fixture",username:"private-user"}],
        ["cos","tencentCos/connections",{secretId:"private-id",secretKey:"fixture"}]
    ]){
        const created=await owner({method:"POST",path,body:{name:"demo",...fields}});
        assert.equal(created.success,true,created.message);
        const ids=[created.result.id,"missing"];
        const read=secrets=>owner({op:"shareResources",body:{kind,ids,secrets}});
        const profiles=(await read(false)).result;
        assert.equal(profiles.length,1);
        assert.ok(!profiles[0].credentials);
        const [resource]=(await read(true)).result;
        const shares=[{kind,id:connectionId,resource,canDelegate:true,sharedBy:"owner"}];
        const list=await guest({path,shares});
        assert.doesNotMatch(JSON.stringify(list),/fixture|private-|credentials/);
        assert.deepEqual(list.result,[{...profiles[0].profile,id:connectionId,shared:true,canDelegate:true,sharedBy:"owner"}]);
        assert.deepEqual((await guest({path})).result,[]);
        const request=kind==="cos"?{op:"cos",body:{connectionId}}:
            {op:"credentials",area:path.split("/")[0],id:connectionId+(kind==="redis"?"::db:3":"")};
        const login=await guest({...request,shares});
        assert.equal(login.success,true,login.message);
        assert.equal(login.result.password??login.result.secretKey,"fixture");
        if(kind==="redis")assert.equal(login.result.db,3);
        assert.equal((await guest(request)).success,false);
        const exported=await guest({method:"POST",path:"dataShare/export",shares,
            body:{categories:[kind],shareKey:"test-key"}});
        assert.deepEqual(JSON.parse(exported.result.ciphertext)[kind],[]);
        const deletion=kind==="redis"?{method:"POST",path:path+"/"+connectionId+"/delete"}:
            {method:"DELETE",path:path+"/"+connectionId};
        assert.equal((await guest({...deletion,shares})).success,false);
        if(kind==="redis"){
            const target={connectionId,db:3};
            const write={type:"string",key:"key",value:"value"};
            const batch={method:"POST",path:"redis/batch",body:{targets:[target],deletes:[],writes:[write]}};
            assert.deepEqual((await guest({...batch,shares})).result.results[0].written,["key"]);
            assert.deepEqual((await guest(batch)).result.results[0].written,[]);
            const force={method:"POST",path:"redis/batch/force",body:{items:[{...target,write}]}};
            assert.equal((await guest({...force,shares})).result.results[0].ok,true);
            assert.equal((await guest(force)).result.results[0].ok,false);
        }
        if(kind!=="mysql")continue;
        assert.equal(login.result.settings.readOnly,true);
        assert.equal((await guest({...request,id:"",body:{id:connectionId,host:"localhost",port:3306,user:"demo"},shares})).success,false);
        assert.equal((await guest({path:"mysqlConn/"+connectionId+"/secrets",shares})).success,false);
        const query="databaseManager/query-consoles",tabs="databaseManager/workspace-tabs";
        const body={connectionId,database:"db",table:"demo",sql:"select 1"};
        const post=path=>guest({method:"POST",path,body,shares});
        const consoleRow=await post(query);
        const tab=await post(tabs+"/tables");
        assert.equal(consoleRow.success,true,consoleRow.message);
        assert.equal(tab.success,true,tab.message);
        assert.equal((await guest({path:tabs,shares})).result.length,2);
        assert.deepEqual((await guest({path:tabs})).result,[]);
        assert.equal((await guest({path:query+"/history"})).result[0].connectionAvailable,false);
        assert.equal((await guest({method:"POST",path:tabs+"/close",shares,
            body:{consoles:[consoleRow.result],tableTabs:[tab.result.id]}})).success,true);
        assert.deepEqual((await guest({path:tabs,shares})).result,[]);
        assert.equal((await post(query+"/"+consoleRow.result.id+"/reopen")).success,true);
    }
});

async function httpTeam(t){
    const dir=mkdtempSync(join(tmpdir(),"http-team-"));
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    execFileSync(process.execPath,[fileURLToPath(new URL("../build.mjs",import.meta.url)),join(dir,"http.js")]);
    const source=readFileSync(join(dir,"storage.js"),"utf8");
    const owner=await workspace(t,source),guest=await workspace(t,source);
    async function run(fn,packet){
        const res=await fn(packet);
        if(!res.success)throw Error(res.message);
        return res.result;
    }
    const call=(path,body,method=body?"POST":"GET")=>run(owner,{path:"httpClient/"+path,body,actor:"root",method});
    const {id:collectionId}=await call("collections",{name:"Example"});
    const action=(action,body)=>call("collab",{collectionId,action,...body});
    return {owner,guest,run,call,collectionId,action};
}

test("HTTP snapshots isolate drafts, narrow grants, conflicts and recycle generations",async t=>{
    const {owner,guest,run,call,collectionId,action}=await httpTeam(t);
    const folder=await call("folders",{collectionId,name:"API"});
    const url="https://EXAMPLE.com:443/login?key=yes";
    const request=await call("requests",{collectionId,folderId:folder.id,name:"Login",method:"POST",url,auth:{token:"private"},headers:[{key:"Cookie",value:"private"}]});
    const other=await call("requests",{collectionId,name:"Unrelated",url:"/private",method:"POST"});
    const rid="r:"+request.id;
    const publish=async()=>{
        const {changes,version}=await action("diff");
        return action("publish",{keys:changes.map(c=>c.key),version});
    };
    const patch=body=>call("requests/"+request.id,body,"PUT");
    const preview=await action("diff");
    await patch({timeoutMs:5000});
    await assert.rejects(action("publish",{keys:preview.changes.map(c=>c.key),version:0}),/失效/);
    await publish();
    const httpAccess=[{id:"share-s",owner:"root",resourceId:rid,editor:false,delegate:false}];
    const read=(action,body={})=>run(owner,{actor:"testA",httpAccess,op:"httpPublic",body:{owner:"root",action,...body}});
    const access=async()=>({actor:"testA",httpAccess,httpStatus:{root:await read("status",{hydrate:true})}});
    const client=async(path,body,method=body?"POST":"GET",extra={})=>run(guest,{...await access(),method,path:"httpClient/"+path,body,...extra});
    const [received]=await client("collections");
    assert.equal(received.pathOnly,true);
    const tree=await client("collections/"+received.id+"/tree");
    assert.equal(tree.requests.length,1);
    const id=tree.requests[0].id;
    const get=()=>client("requests/"+id);
    assert.doesNotMatch(JSON.stringify(await get()),/private/);
    await assert.rejects(client("requests",{collectionId:received.id,name:"Denied"}));
    await client("requests/"+id,{timeoutMs:2345},"PUT");
    await patch({timeoutMs:9000});
    await publish();
    const remote=async(action,fields={})=>{
        const body={action,owner:"root",collectionId:received.id,...fields};
        return client("collab",body,"POST",{publicData:await read(action,body)});
    };
    let d=await remote("diff");
    assert.equal(d.updates[0].conflict,true);
    await remote("reset",{keys:d.changes.map(c=>c.key),version:d.version});
    assert.equal((await get()).timeoutMs,5000);
    await patch({timeoutMs:12345});
    await call("requests/"+other.id,{name:"still private"},"PUT");
    const del=path=>call(path,null,"DELETE");
    await del("requests/"+request.id);
    await assert.rejects(get());
    assert.ok((await client("collab",{action:"overview"})).events.some(e=>e.kind==="delete"));
    await assert.rejects(call("requests",{collectionId,name:"Other method",url:"https://example.com/login?test",method:"DELETE"}),/回收站/);
    await del("folders/"+folder.id);
    await assert.rejects(action("restore",{id:rid}),/先恢复/);
    await action("restore",{id:"f:"+folder.id});
    await assert.rejects(get());
    await action("restore",{id:rid});
    assert.equal((await get()).timeoutMs,5000);
    d=await remote("diff");
    assert.equal(d.updates[0].after,9000);
    assert.equal((await call("requests/"+request.id)).timeoutMs,12345);
    assert.equal((await action("diff")).changes.length,2);
    const current=await action("diff");
    const previewHistory=await action("history",{target:1,version:current.version});
    const timeout=previewHistory.changes.find(c=>c.field==="timeoutMs");
    assert.equal(timeout.after,5000);
    await action("restoreFields",{target:1,version:current.version,keys:[timeout.key]});
    assert.equal((await call("requests/"+request.id)).timeoutMs,5000);
    assert.equal((await action("diff")).version,current.version);
    assert.equal((await remote("diff")).updates[0].after,9000);
    await patch({query:[{key:"foo",value:"one"},{key:"bar",value:"two"}]});
    const params=await action("diff");
    const foo=params.changes.find(c=>c.parameter==="foo");
    await action("publish",{keys:[foo.key],version:params.version});
    assert.deepEqual((await remote("diff")).updates.filter(c=>c.parameter).map(c=>c.parameter),["foo"]);
    assert.deepEqual((await action("diff")).changes.filter(c=>c.parameter).map(c=>c.parameter),["bar"]);
    await del("requests/"+request.id);
    await action("purge",{id:rid});
    assert.ok((await call("requests",{collectionId,name:"New",url,method:"GET"})).id);
    await assert.rejects(get());
});

test("HTTP collaboration keeps case routing, credentials and linked request identities separate",async t=>{
    const {owner,guest,run,call,collectionId,action}=await httpTeam(t);
    const httpAccess=[{owner:"root",resourceId:"c:"+collectionId,editor:true}];
    const read=(action,fields={})=>run(owner,{actor:"guest",httpAccess,op:"httpPublic",body:{owner:"root",...fields,action}});
    const client=async(path,body,method=body?"POST":"GET",extra={})=>run(guest,{
        actor:"guest",httpAccess,httpStatus:{root:await read("status",{hydrate:true})},method,path:"httpClient/"+path,body,...extra
    });
    const publish=async(filter=()=>true)=>{
        const {version,changes}=await action("diff");
        await action("publish",{version,keys:changes.filter(filter).map(c=>c.key)});
    };
    const headers=[{key:"A",value:"1"},{key:"B",value:"2"}];
    const request=await call("requests",{collectionId,name:"Public",url:"/public",method:"GET",headers});
    await publish();
    const {id:cid}=(await client("collections"))[0];
    const tree=()=>client("collections/"+cid+"/tree");
    const path="requests/"+(await tree()).requests[0].id;
    const remote=async(action,fields={})=>{
        const body={action,owner:"root",collectionId:cid,...fields};
        return client("collab",body,"POST",{publicData:await read(action==="submit"?"read":action,body)});
    };
    const apply=async action=>{
        const {version,changes,updates}=await remote("diff");
        return remote(action,{version,keys:(action==="update"?updates:changes).map(c=>c.key)});
    };
    await t.test("publishing a case excludes the parent's draft route",async()=>{
        await call("requests/"+request.id,{url:"/draft",method:"PATCH"},"PUT");
        await call("requests/"+request.id+"/cases",{name:"Example"});
        await publish(c=>c.id.startsWith("e:"));
        const {updates}=await remote("diff");
        assert.equal(updates.length,1);
        assert.doesNotMatch(JSON.stringify(updates),/draft|PATCH/);
        await apply("update");
        const example=(await tree()).requests[0].cases.find(c=>c.name==="Example");
        assert.equal((await client("cases/"+example.id)).url,"/public");
    });
    await t.test("whole-list updates and resets preserve private headers",async()=>{
        const secret={key:"Authorization",value:"private"};
        const reversed=[...headers].reverse();
        await client(path,{headers:[...headers,secret]},"PUT");
        await call("requests/"+request.id,{headers:reversed},"PUT");
        await publish(c=>c.field==="headers");
        await apply("update");
        assert.deepEqual((await client(path)).headers,[...reversed,secret]);
        await client(path,{headers:[...headers,secret]},"PUT");
        await apply("reset");
        assert.deepEqual((await client(path)).headers,[...reversed,secret]);
    });
    await t.test("accepting linked additions remaps request and case references",async()=>{
        const add=(name,extra)=>client("requests",{collectionId:cid,name,url:"/"+name,...extra});
        const target=await add("Target");
        const caseId=(await tree()).requests.find(r=>r.id===target.id).cases[0].id;
        await add("Caller",{preOps:[{type:"sendRequest",requestId:target.id,caseId}]});
        const proposal=await apply("submit");
        const {id:mergeId}=await read("submit",proposal);
        const {changes}=await action("review",{mergeId});
        await action("accept",{mergeId,keys:changes.map(c=>c.key)});
        await publish(c=>c.field==="create");
        await apply("update");
        const {requests}=await tree();
        const permanent=requests.find(r=>r.name==="Target");
        assert.notEqual(permanent.id,target.id);
        const caller=await client("requests/"+requests.find(r=>r.name==="Caller").id);
        assert.equal(caller.preOps[0].requestId,permanent.id);
        assert.equal(caller.preOps[0].caseId,permanent.cases[0].id);
    });
});
