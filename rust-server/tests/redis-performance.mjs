// Run from the project root after building the release binary.
// NODE_TOOLS_TEST_BIN can point to another build for comparison.
import assert from "node:assert/strict";
import {spawn, execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {connect, createServer} from "node:net";
import {join, resolve} from "node:path";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";

test("Redis Keys reuses warm connections and batches lookups", {timeout:30000}, async t=>{
    const dir=await mkdtemp("/tmp/node-tools-redis-");
    const socket=join(dir,"redis.sock");
    const children=[];
    const launch=(exe,args,env)=>{
        const child=spawn(exe,args,{cwd:dir,env,stdio:["ignore","pipe","inherit"]});
        children.push(child);
        return child;
    };
    const host="127.0.0.1";
    let connections=0, rounds=0;
    const proxy=createServer(client=>{
        connections++;
        const upstream=connect(socket);
        upstream.pipe(client);
        upstream.on("error",()=>client.destroy());
        client.on("error",()=>upstream.destroy());
        client.on("close",()=>upstream.destroy());
        // Group writes arriving during the simulated latency window. A pipeline
        // can span multiple TCP chunks, while serial requests wait for a reply.
        let pending=[];
        client.on("data",chunk=>{
            pending.push(chunk);
            if(pending.length>1)return;
            rounds++;
            setTimeout(()=>{
                upstream.write(Buffer.concat(pending));
                pending=[];
            },5);
        });
    });
    t.after(async()=>{
        proxy.close();
        for(const child of children.reverse()){
            if(child.pid && child.exitCode===null && !child.signalCode){
                const done=once(child,"exit");
                child.kill();
                await done;
            }
        }
        await rm(dir,{recursive:true,force:true});
    });
    const redis=launch("redis-server",["--port","0","--unixsocket",socket,"--save","","--appendonly","no"]);
    await once(redis,"spawn");
    const cli=(...args)=>execFileSync("redis-cli",["-s",socket,...args],{
        stdio:["ignore","pipe","pipe"],encoding:"utf8",env:{PATH:process.env.PATH}
    }).trim();
    for(let i=0;i<100;i++){
        assert.equal(redis.exitCode,null);
        try{if(cli("PING")==="PONG")break;}catch{}
        await delay(25);
    }
    const keys=Array.from({length:100},(_,i)=>"leaf-"+i);
    assert.equal(cli("MSET",...keys.flatMap(key=>[key,"value"])),"OK");
    proxy.listen(0,host);
    await once(proxy,"listening");
    await writeFile(join(dir,"index.html"),"fixture");
    const env={...process.env,NODE_TOOLS_DATA:dir,NODE_TOOLS_WEB:dir,NODE_TOOLS_BIND:host+":0"};
    delete env.NODE_TOOLS_IMPORT_SQLITE;
    const service=launch(resolve(process.env.NODE_TOOLS_TEST_BIN||"rust-server/target/release/node-tools-server"),[],env);
    await once(service,"spawn");
    const [line]=await once(service.stdout,"data");
    const base=String(line).trim().split(" ").at(-1);
    let cookie="";
    async function api(path,body){
        const res=await fetch(base+path,{
            method:"POST",body:JSON.stringify(body),signal:t.signal,
            headers:{cookie,"content-type":"application/json","x-node-tools-database":"1"}
        });
        if(res.headers.has("set-cookie"))cookie=res.headers.get("set-cookie").split(";")[0];
        const r=await res.json();
        assert.equal(r.code,200,path+" "+r.message);
        return r.result;
    }
    const db="/redis/connections";
    const {id}=await api(db,{name:"redis",host,port:proxy.address().port});
    const path=db+"/"+id+"/keys/";
    await api(path+"scan-tree",{filterPattern:"warmup"});
    async function measure(action,body){
        rounds=connections=0;
        const start=performance.now();
        const result=await api(path+action,body);
        const ms=performance.now()-start;
        t.diagnostic(`${action}: ${ms.toFixed(1)} ms, ${connections} new connections, ${rounds} delayed batches`);
        return {result,rounds,connections};
    }
    const scan=await measure("scan-tree",{pageSize:100});
    assert.deepEqual(scan.result.nodes.map(n=>n.key).sort(),[...keys].sort());
    for(const node of scan.result.nodes){
        assert.equal(node.type,"leaf");
        assert.equal(node.keyType,"string");
        assert.equal(node.ttl,-1);
    }
    const sample=keys.slice(0,50);
    const memory=await measure("memory",{keys:sample});
    assert.deepEqual(memory.result.items.map(item=>item.key),sample);
    assert.ok(memory.result.items.every(item=>Number.isInteger(item.bytes)&&item.bytes>0));
    // Budget for TCP fragmentation without depending on wall-clock speed.
    assert.ok(scan.rounds>0 && scan.rounds<=5,"scan-tree should batch TYPE and TTL");
    assert.ok(memory.rounds>0 && memory.rounds<=3,"memory should batch MEMORY USAGE");
    assert.equal(scan.connections+memory.connections,0,"reuse the warmed connection");

    const missing=await api(path+"memory",{keys:["leaf-1","absent","leaf-2"]});
    assert.equal(missing.items[1].bytes,null);
    assert.ok(missing.items[2].bytes>0);
    assert.deepEqual((await api(path+"memory",{keys:[]})).items,[]);

    // Force the last SCAN batch to span multiple UI pages, including a zero start cursor.
    const folder="test[*]?\\";
    const names=Array.from({length:717},(_,i)=>folder+":part:"+i);
    cli("MSET",...names.flatMap(k=>[k,"data"]),"testX:part:1","other");
    const options={prefixPath:[folder,"part"],pageSize:81};
    let cursor="0";
    const found=[];
    do{
        const page=await api(path+"scan-tree",{...options,cursor});
        assert.ok(page.nodes.length<=options.pageSize);
        found.push(...page.nodes.map(n=>n.key));
        assert.ok(found.length<=names.length);
        assert.equal(page.hasMore,page.cursor!=="0");
        cursor=page.cursor;
    }while(cursor!=="0");
    assert.deepEqual(found.sort(),names.sort());
    for(const filterPattern of ["712","part:712","*part:71?","part"]){
        const result=await api(path+"scan-tree",{...options,filterPattern});
        const expected=filterPattern==="part"?81:filterPattern.endsWith("?")?7:1;
        assert.equal(result.nodes.length,expected);
    }
    const other=db+"/"+id+"::db:1/keys/scan-tree";
    cli("-n","1","SET","isolated","data");
    assert.deepEqual((await api(other,{})).nodes.map(n=>n.key),["isolated"]);
    assert.equal((await api(path+"scan-tree",{filterPattern:"isolated"})).nodes.length,0);
    const custom=(await api(db,{name:"custom",host,port:proxy.address().port,keyDelimiter:"**"})).id;
    cli("SET","foo**bar","data");
    assert.deepEqual((await api(db+"/"+custom+"/keys/scan-tree",{prefixPath:["foo"]})).nodes.map(n=>n.key),["foo**bar"]);
    cli("CLIENT","KILL","TYPE","normal","SKIPME","yes");
    await delay(30);
    assert.equal((await api(other,{})).nodes[0].key,"isolated");
});
