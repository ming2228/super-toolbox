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
        crypto:(_,value)=>JSON.stringify({value}),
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
