import {startStandalone} from "./standalone.mjs";
import {test} from "node:test";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import ssh2 from "ssh2";
import {connect} from "node:net";
import {createHash} from "node:crypto";
import {readFile,mkdtemp,writeFile,rm} from "node:fs/promises";
import {createServer} from "node:net";
import {setTimeout as delay} from "node:timers/promises";
import {join} from "node:path";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";

async function port(){
    const s=createServer().listen(0,"127.0.0.1");
    await once(s,"listening");
    const value=s.address().port;s.close();await once(s,"close");return String(value);
}
test("isolated MySQL and Redis browsing",{timeout:90000},async t=>{
    const dir=await mkdtemp("/tmp/super-toolbox-sql-");
    const children=[];
    const launch=(exe,args,env=process.env)=>{
        const child=spawn(exe,args,{cwd:dir,env,stdio:["ignore","pipe","inherit"]});
        children.push(child);return child;
    };
    t.after(async()=>{
        for(const c of children.reverse()){
            if(c.exitCode===null&&!c.signalCode){const done=once(c,"exit");c.kill();await done;}
        }
        await rm(dir,{recursive:true,force:true});
    });
    const mysql=await port(),redis=await port(),socket=join(dir,"mysql.sock");
    const data="--datadir="+join(dir,"db");
    const password=randomUUID();
    execFileSync("mysqld",["--no-defaults","--initialize-insecure",data,"--log-error="+join(dir,"init.log")],{cwd:dir});
    const init=join(dir,"seed.sql");
    await writeFile(init,[
        "ALTER USER 'root'@'localhost' IDENTIFIED BY '"+password+"';",
        "CREATE DATABASE fixture;",
        "CREATE DATABASE catalog_empty;",
        "CREATE DATABASE search_space;",
        "CREATE TABLE search_space.bzg_mini_shop (id INT PRIMARY KEY);",
        "CREATE VIEW search_space.shop_view AS SELECT id FROM search_space.bzg_mini_shop;",
        "CREATE TABLE fixture.items (id INT PRIMARY KEY, title VARCHAR(50));",
        "INSERT INTO fixture.items VALUES (1,'sample'),(2,NULL);"
    ].join("\n"),{mode:0o600});
    const mysqld=launch("mysqld",["--no-defaults",data,"--bind-address=127.0.0.1","--mysqlx=OFF","--port="+mysql,"--socket="+socket,"--pid-file="+join(dir,"sql.pid"),"--init-file="+init]);
    const cache=launch("redis-server",["--bind","127.0.0.1","--port",redis,"--save","","--appendonly","no"]);
    const {service,base,request}=await startStandalone(dir);
    children.push(service);
    let cookie="";
    async function api(path,body,method=body?"POST":"GET",expected=200){
        const res=await request(base+path,{method,body:JSON.stringify(body),headers:{cookie,"content-type":"application/json","x-node-tools-database":"1","x-node-tools-mcp-settings":"1"}});
        if(res.headers.has("set-cookie"))cookie=res.headers.get("set-cookie").split(";")[0];
        const r=await res.json();assert.equal(r.code,expected,path+" "+r.message);return r.result;
    }
    for(let i=0;i<100;i++){
        assert.equal(mysqld.exitCode,null);assert.equal(cache.exitCode,null);
        try{
            execFileSync("mysql",["--no-defaults","--socket="+socket,"-uroot","-e","select 1 from fixture.items"],{env:{...process.env,MYSQL_PWD:password},stdio:"ignore"});
            break;
        }catch{await delay(100);}
    }
    const host="127.0.0.1";
    const db="/databaseManager/connections";
    const serverPublicKey=await readFile(join(dir,"db","public_key.pem"),"utf8");
    const login={host,port:+mysql,user:"root",password};
    const baseline=await api(db+"/test",{...login,transport:{serverPublicKey}});
    await t.test("MySQL binary metadata and DDL hover before the first query",async t=>{
        // Only this connection requests a binary result from the isolated MySQL fixture.
        const statements=new Map([
            ["SELECT VERSION()", "SELECT CAST(VERSION() AS BINARY)"],
            ["SHOW DATABASES", "SELECT CAST(SCHEMA_NAME AS BINARY) FROM information_schema.SCHEMATA"]
        ]);
        const rewritten=new Set();
        let pauseQuery;
        function holdQueries(prefix,count=1){
            const held=[];
            const paused=new Promise(resolve=>{
                pauseQuery=(sql,resume)=>{
                    sql=sql.replace(/^\/\*nt-[a-f0-9]{32}\*\/ /,"");
                    if(held.length===count||!sql.startsWith(prefix))return false;
                    held.push(resume);
                    if(held.length===count)resolve(sql);
                    return true;
                };
            });
            return {paused,release(){
                pauseQuery=undefined;
                for(const resume of held)resume();
            }};
        }
        let connections=0,lastClient,rejectNew=false;
        const proxy=createServer(client=>{
            if(rejectNew)return client.destroy();
            connections++;
            lastClient=client;
            const upstream=connect(+mysql,host);
            upstream.pipe(client);
            upstream.on("error",()=>client.destroy());
            client.on("error",()=>upstream.destroy());
            client.on("close",()=>upstream.destroy());
            let pending=Buffer.alloc(0);
            client.on("data",chunk=>{
                pending=Buffer.concat([pending,chunk]);
                // TCP chunks may split or combine MySQL packets (3-byte length + sequence).
                while(pending.length>=4){
                    const size=4+pending.readUIntLE(0,3);
                    if(pending.length<size)return;
                    let packet=pending.subarray(0,size);
                    pending=pending.subarray(size);
                    const sql=packet[4]===0x16 ? packet.toString("utf8",5) : null; // COM_STMT_PREPARE
                    if(statements.has(sql)){
                        packet=Buffer.concat([packet.subarray(0,5),Buffer.from(statements.get(sql))]);
                        packet.writeUIntLE(packet.length-4,0,3);
                        rewritten.add(sql);
                    }
                    // Hold only the requested number of queries. Other sockets must stay usable.
                    if(pauseQuery && (packet[4]===0x03 || packet[4]===0x16)){
                        if(pauseQuery(packet.toString("utf8",5),()=>upstream.write(packet)))continue;
                    }
                    upstream.write(packet);
                }
            });
        });
        proxy.listen(0,host);
        await once(proxy,"listening");
        try{
            const result=await api(db+"/test",{...login,port:proxy.address().port});
            assert.deepEqual(rewritten,new Set(statements.keys()));
            assert.equal(result.version,baseline.version);
            assert.ok(result.databases.includes("fixture"));
            await t.test("metadata reuses one socket, reconnects and respects settings",async()=>{
                const config={...login,name:"catalog",port:proxy.address().port,settings:{transaction:"manual"}};
                const {id}=await api(db,config);
                const path=db+"/"+id;
                const before=connections;
                // Only an idle connection guarantees reuse. The paused scan
                // below exercises concurrent reads without a timing assumption.
                const catalog=await api(path+"/catalog");
                const databases=await api(path+"/databases");
                const tables=await api(path+"/tables?database=search_space");
                assert.equal(catalog.version,baseline.version);
                assert.deepEqual(catalog.databases,databases.databases);
                assert.ok(catalog.databases.includes("catalog_empty"));
                assert.deepEqual(catalog.tables.catalog_empty??[],[]);
                assert.deepEqual(catalog.tables.search_space,[
                    {name:"bzg_mini_shop",type:"table"},{name:"shop_view",type:"view"}
                ]);
                assert.deepEqual(catalog.tables.search_space,tables);
                await api(path+"/search?q=minishop");
                assert.equal(connections,before+1);
                const closed=once(lastClient,"close");
                lastClient.destroy();
                await closed;
                assert.deepEqual((await api(path+"/catalog")).tables.search_space,tables);
                assert.equal(connections,before+2);
                const session=randomUUID().replaceAll("-","");
                await api(path+"/query",{session,database:"fixture",sql:"SELECT 1"});
                await api(path+"/catalog");
                assert.equal(connections,before+3);
                await api(path+"/session",{session,action:"rollback"});
                await api(path+"/session",{session,action:"close"});
                await api(path,{...config,settings:{databases:["fixture"]}},"PATCH");
                assert.deepEqual(await api(path+"/catalog"),{
                    version:baseline.version,databases:["fixture"],tables:{fixture:[{name:"items",type:"table"}]}
                });
                assert.equal(connections,before+4);
                await api(path,{...config,settings:{databases:[]}},"PATCH");
                assert.deepEqual(await api(path+"/catalog"),{version:baseline.version,databases:[],tables:{}});
                await api(path,undefined,"DELETE");
            });
            async function checkManualExpansion(t,connectionCount,catalogCount){
                const settings={transaction:"manual",databases:["search_space"]};
                const paths=[];
                for(let i=0;i<connectionCount;i++){
                    const {id}=await api(db,{...login,name:"slow-catalog-"+i,port:proxy.address().port,settings});
                    const path=db+"/"+id;
                    paths.push(path);
                    t.after(()=>api(path,undefined,"DELETE"));
                }
                async function browse(path){
                    const [databases,tables]=await Promise.all([
                        api(path+"/databases"),api(path+"/tables?database=search_space")
                    ]);
                    assert.deepEqual(databases.databases,["search_space"]);
                    assert.deepEqual(tables.map(row=>row.name),["bzg_mini_shop","shop_view"]);
                    return tables;
                }
                const {paused,release}=holdQueries("SELECT TABLE_SCHEMA,TABLE_NAME,",catalogCount);
                const catalogs=paths.slice(0,catalogCount).map(path=>api(path+"/catalog"));
                const firstCatalog=Promise.race(catalogs).then(()=>null);
                async function beforeCatalog(request){
                    const result=await Promise.race([request,firstCatalog]);
                    assert.notEqual(result,null,"catalog finished before release");
                    return result;
                }
                const reads=[];
                try{
                    // Wait for the actual SQL packets, then keep every catalog blocked until all reads finish.
                    await beforeCatalog(paused);
                    reads.push(...paths.map(browse));
                    await beforeCatalog(Promise.all(reads));
                    if(catalogCount===1){
                        const pendingSearch=api(paths[0]+"/search?q=minishop");
                        reads.push(pendingSearch);
                        const search=await beforeCatalog(pendingSearch);
                        assert.deepEqual(search.matches,[{database:"search_space",name:"bzg_mini_shop",type:"table"}]);
                    }
                }finally{
                    release();
                    await Promise.allSettled([...catalogs,...reads]);
                }
                for(const [i,catalog] of catalogs.entries()){
                    assert.deepEqual((await catalog).tables.search_space,await reads[i]);
                }
                const after=connections;
                assert.deepEqual((await api(paths[0]+"/databases")).databases,["search_space"]);
                assert.equal(connections,after,"reuse the original connection after the catalog finishes");
            }
            await t.test("manual expansion and search finish while the same connection's catalog is paused",
                t=>checkManualExpansion(t,1,1));
            await t.test("five connections can list databases and tables while three catalogs occupy all search slots",
                t=>checkManualExpansion(t,5,3));
            await t.test("a slow manual read does not keep a catalog waiting on the same socket",async t=>{
                const settings={databases:["search_space"]};
                const {id}=await api(db,{...login,name:"slow-manual",port:proxy.address().port,settings});
                const path=db+"/"+id;
                t.after(()=>api(path,undefined,"DELETE"));
                const {paused,release}=holdQueries("SELECT TABLE_NAME,CAST(TABLE_TYPE");
                const manual=api(path+"/tables?database=search_space");
                const finished=manual.then(()=>null);
                let catalog;
                try{
                    assert.ok(await Promise.race([paused,finished]),"manual query not observed");
                    catalog=await Promise.race([api(path+"/catalog"),finished]);
                    assert.ok(catalog,"catalog waited for manual read");
                }finally{
                    release();
                    await Promise.allSettled([manual]);
                }
                assert.deepEqual(catalog.tables.search_space,await manual);
            });
            await t.test("cold hover needs no index listing even when MySQL rejects DISTINCT with 3065",async()=>{
                // Reproduce the strict server's rejection on versions that accept the original alias.
                const listing="SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY INDEX_NAME";
                statements.set(listing,listing.replace("INDEX_NAME AS name","COLUMN_NAME AS name"));
                const {id}=await api(db,{...login,name:"cold-hover",port:proxy.address().port,settings:{readOnly:true}});
                const sql="SELECT title FROM items";
                const input={database:"fixture",session:randomUUID().replaceAll("-",""),sql};
                const hover=word=>api(db+"/"+id+"/query/hover",{...input,position:sql.indexOf(word)+1});
                const table=await hover("items");
                assert.equal(table?.kind,"table",table?.message);
                assert.match(table.definition.sql,/CREATE TABLE/);
                const column=await hover("title");
                assert.equal(column?.kind,"column",column?.message);
                assert.equal(column.column.name,"title");
                assert.ok(!rewritten.has(listing));
            });
            await t.test("a buffered export row cannot acknowledge a failed KILL",async()=>{
                const {id}=await api(db,{...login,name:"buffered-stop",port:proxy.address().port,settings:{readOnly:true}});
                const url=db+"/"+id+"/export";
                const session=randomUUID().replaceAll("-","");
                const admin=sql=>execFileSync("mysql",["--no-defaults","--socket="+socket,"-uroot","-e",sql],
                    {env:{...process.env,MYSQL_PWD:password}});
                // Flush a large first row before MySQL sleeps on the second.
                admin("CREATE VIEW fixture.slow_rows AS SELECT id, IF(id=1,REPEAT('b',600000),SLEEP(20)) AS payload FROM fixture.items");
                const {paused,release}=holdQueries("SELECT CAST(`id`");
                let job,released=false;
                try{
                    const {jobId}=await api(url,{session,format:"json",source:"table",database:"fixture",table:"slow_rows"});
                    job=url+"/"+jobId;
                    assert.ok(await Promise.race([paused,delay(3000,null,{ref:false})]));
                    rejectNew=true;
                    await api(job+"/cancel",{},"POST",400);
                    release();
                    released=true;
                    await delay(500);
                    await api(job+"/cancel",{},"POST",400);
                }finally{
                    rejectNew=false;
                    if(!released)release();
                    if(job)await api(job+"/cancel",{});
                    admin("DROP VIEW fixture.slow_rows");
                }
            });
            await t.test("progress exposes the executed SQL and counts before reading data",async()=>{
                const {id}=await api(db,{...login,name:"progress",port:proxy.address().port,settings:{readOnly:true,transaction:"manual"}});
                const conn=db+"/"+id+"/",session=randomUUID().replaceAll("-","");
                async function check(input,prefix,total){
                    const {paused,release}=holdQueries(prefix);
                    let job;
                    try{
                        const {jobId}=await api(conn+"export",{session,format:"json",...input});
                        job=conn+"export/"+jobId;
                        const captured=await Promise.race([paused,delay(2500,null,{ref:false})]);
                        const p=await api(job+"/progress",{});
                        assert.ok(captured,p.message??"data query not observed");
                        assert.equal(p.status,"running");
                        assert.equal(p.rows,0);
                        assert.equal(p.totalRows,total);
                        assert.equal(p.sql,captured);
                        assert.ok(!JSON.stringify(p).includes(password));
                        assert.equal((await api(job+"/progress",{omitSql:true})).sql,undefined);
                        // Closing a tab must detach a pinned session even while it is exporting.
                        if(input.source==="table")await api(conn+"session",{session,action:"close"});
                        return p.sql;
                    }finally{
                        release();
                        if(job)await api(job+"/cancel",{});
                    }
                }
                const sql="SELECT id FROM items ORDER BY id LIMIT 2 -- explicit limit";
                const result=await api(conn+"query",{session,database:"fixture",sql});
                const input={source:"query",sql,index:0,batchId:result.batchId,replayToken:result.results[0].replayToken};
                assert.equal(await check({...input,limit:1},sql,2),sql);
                const table={source:"table",database:"fixture",table:"items",filterColumn:"title",filter:"amp"};
                const template=await check({...table,limit:2},"SELECT CAST(`id`",1);
                assert.match(template,/WHERE LOCATE\(\?,CAST\(`title` AS CHAR\)\)>0 .* LIMIT 2$/);
                assert.ok(!template.includes("amp"));
                await api(conn+"session",{session,action:"rollback"},"POST",400);
            });
        }finally{proxy.close();}
    });
    const pair=ssh2.utils.generateKeyPairSync("ed25519");
    const fingerprint="SHA256:"+createHash("sha256").update(ssh2.utils.parseKey(pair.public).getPublicSSH()).digest("base64").replace(/=+$/,"");
    const sshd=new ssh2.Server({hostKeys:[pair.private]},client=>{
        client.on("error",()=>{}).on("authentication",ctx=>{
            if(ctx.method==="password"&&ctx.password===password)ctx.accept();else ctx.reject();
        }).on("tcpip",(accept,reject,info)=>{
            if(info.destIP!==host||info.destPort!==+mysql)return reject();
            const channel=accept(),socket=connect(+mysql,host);
            socket.on("error",()=>channel.destroy());channel.on("error",()=>socket.destroy());
            socket.pipe(channel).pipe(socket);
        });
    });
    sshd.listen(0,host);await once(sshd,"listening");t.after(()=>sshd.close());
    const ssh={auth:"password",host,port:sshd.address().port,user:"test",fingerprint};
    const tunnel={...login,sshSecret:password,transport:{ssh}};
    await api(db+"/test",tunnel);
    await api(db+"/test",{...tunnel,transport:{ssh:{...ssh,fingerprint:"SHA256:"+"x".repeat(43)}}},"POST",400);
    const mysqlId=(await api(db,{name:"mysql",host,port:+mysql,user:"root",password})).id;
    const conn=db+"/"+mysqlId+"/";
    // No prior tree expansion or query session. Table hits must include their parent database.
    for(const q of ["bzg_mini","mini_s","mini_sh","minish","minishop","BZGMINISHOP"]){
        const found=await api(conn+"search?q="+q);
        assert.ok(found.databases.includes("search_space"),q);
        assert.deepEqual(found.matches.filter(row=>row.database==="search_space"),
            [{database:"search_space",name:"bzg_mini_shop",type:"table"}],q);
    }
    assert.ok((await api(conn+"search?q=searchspace")).databases.includes("search_space"));
    assert.ok((await api(conn+"databases")).databases.includes("fixture"));
    assert.equal((await api(conn+"tables?database=fixture"))[0].name,"items");
    const target="?database=fixture&table=items";
    assert.deepEqual((await api(conn+"schema"+target)).primaryKey,["id"]);
    const itemDdl=await api(conn+"ddl"+target);
    assert.match(itemDdl.sql,/CREATE TABLE/);
    assert.deepEqual(itemDdl.indexes,["PRIMARY"]);
    assert.deepEqual((await api(conn+"rows"+target)).rows.map(r=>r.cells),[["1","sample"],["2",null]]);
    assert.match((await api(conn+"ddl",{database:"fixture",table:"items",change:{kind:"comment",comment:"hello"},apply:false})).sql,/hello/);
    await api("/databaseManager/query/diagnostics",{sql:"SELECT 1"});
    await api("/databaseManager/clipboard",{cells:["a","b"]},"PUT");
    assert.deepEqual(await api("/databaseManager/clipboard/resolve",{text:"a\nb"}),["a","b"]);
    const ref={database:"fixture",sql:"SELECT title FROM items",position:20};
    assert.equal((await api(conn+"ddl/reference",ref)).definition?.target.table,"items");
    assert.equal((await api(conn+"query/hover",{...ref,position:9})).kind,"column");
    assert.equal((await api(conn+"ddl/column"+target+"&column=title")).column.name,"title");
    const otherSql=await api("/mcpSettings/keys",{name:"sql-other",permissions:["database.read"]});
    const access=await api("/mcpSettings/keys",{name:"sql",permissions:["database.read"]});
    const execute=async (sql,token=access.token)=>(await (await fetch(base+"/mcp",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"mysql_execute_sql",arguments:{connectionId:mysqlId,database:"fixture",sql}}})})).json()).result;
    await t.test("MCP direct relation analysis retains database.read and batch checks",async()=>{
        const writer=await api("/mcpSettings/keys",{name:"write-only",permissions:["database.update"]});
        for (const sql of ["SELECT * FROM items","SELECT COUNT(*) FROM fixture.items LIMIT 1"]) {
            assert.equal((await execute(sql,writer.token)).isError,true);
            assert.ok((await execute(sql,access.token)).structuredContent);
        }
        assert.equal((await execute("SELECT * FROM items; DELETE FROM items")).isError,true);
    });
    const output=await execute("SELECT * FROM items");
    assert.match(JSON.stringify(output),/sample/);
    assert.equal((await execute("DELETE FROM items")).isError,true);
    await t.test("MCP asynchronous SQL is private to its key and reuses the session page cache",async()=>{
        const call=async(name,input,token=access.token)=>(await (await fetch(base+"/mcp",{
            method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},
            body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:{connectionId:mysqlId,...input}}})
        })).json()).result;
        assert.equal((await call("mysql_execute_sql",{async:true,sql:"DELETE FROM items"})).isError,true);
        const {sessionId,taskId,status}=(await call("mysql_execute_sql",{
            async:true,database:"fixture",sql:"SELECT * FROM items ORDER BY id"
        })).structuredContent;
        assert.equal(status,"running");
        const task={sessionId,taskId};
        for(const name of ["mysql_query_status","mysql_stop_query","mysql_query_result"])
            assert.equal((await call(name,task,otherSql.token)).isError,true);
        for(let i=0;i<100;i++){
            const progress=(await call("mysql_query_status",task)).structuredContent;
            if(progress.status==="completed")break;
            assert.equal(progress.status,"running",progress.error);
            await delay(50);
        }
        const result=(await call("mysql_query_result",task)).structuredContent;
        assert.equal(result.status,"completed");
        const page=await call("mysql_query_results",{sessionId,batchId:result.batchId,index:0,size:1});
        assert.deepEqual(page.structuredContent.rows,[["1","sample"]]);
        const next=(await call("mysql_execute_sql",{sessionId,async:true,sql:"SELECT 1"})).structuredContent;
        assert.equal((await call("mysql_stop_query",task)).isError,true);
        assert.ok(["stopping","completed"].includes((await call("mysql_stop_query",{sessionId,taskId:next.taskId})).structuredContent.status));
        await call("mysql_close_session",{sessionId});
    });
    const session=randomUUID().replaceAll("-","");
    const query=async(sql,tab=session)=>{
        const input={session:tab,database:"fixture",sql};
        const {ticket,risks}=await api(conn+"query/preflight",input);
        const confirmations=risks.filter(r=>r.level==="high").map(r=>r.confirmation);
        return api(conn+"query",risks.length?{...input,riskTicket:ticket,confirmations}:input);
    };
    const run=await query("SELECT 'a;b' AS x; SELECT * FROM items ORDER BY id");
    assert.deepEqual(run.results.map(v=>v.rows),[[["a;b"]],[["1","sample"],["2",null]]]);
    const page=await api(conn+"query/results/"+run.batchId+"?index=1&page=2&size=1&session="+session);
    assert.deepEqual(page.rows,[["2",null]]);
    const replay=(run,index,page=1)=>{
        const {sql,replayToken}=run.results[index];
        return {session,index,page,sql,replayToken};
    };
    const replayUrl=conn+"query/results/"+run.batchId;
    await api(replayUrl+"/refresh",{...replay(run,1),sql:"SELECT 1"},"POST",400);
    await api(replayUrl+"/refresh",{...replay(run,1),index:0},"POST",400);
    await api(conn+"session",{session,action:"close"});
    assert.deepEqual((await api(replayUrl,replay(run,1,2))).rows,[]);
    const automatic=await api(replayUrl,replay(run,1));
    assert.equal(automatic.rowSource.database,"fixture");
    assert.equal(automatic.rowSource.table,"items");
    assert.deepEqual(automatic.rowSource.schema.primaryKey,["id"]);
    const refresh=await api(replayUrl+"/refresh",replay(run,1,2));
    assert.deepEqual(refresh.result.rowSource,automatic.rowSource);
    assert.equal(refresh.page,1);
    assert.equal(refresh.result.replayToken,run.results[1].replayToken);
    assert.deepEqual(refresh.result.rows,run.results[1].rows);
    const manual=await query("SELECT * FROM items ORDER BY id LIMIT 1 OFFSET 1");
    await api(conn+"session",{session,action:"close"});
    const limited=await api(conn+"query/results/"+manual.batchId+"/refresh",replay(manual,0));
    assert.deepEqual(limited.result.rows,[["2",null]]);
    assert.equal(limited.result.hasNext,undefined);
    assert.equal(limited.result.countable,true);
    assert.equal((await api(conn+"query/results/"+manual.batchId,{...replay(manual,0),countOnly:true})).totalRows,1);
    assert.equal(limited.result.sql,manual.results[0].sql);
    const exportUrl=conn+"export";
    const exportInput=(result,index=0)=>({source:"query",batchId:result.batchId,...replay(result,index),format:"json",threads:6});
    async function exportFile(input,count) {
        const {jobId}=await api(exportUrl,input);
        const job=exportUrl+"/"+jobId;
        for(let i=0;i<400;i++) {
            const p=await api(job+"/progress",{});
            assert.ok(p.totalRows===null||Number.isSafeInteger(p.totalRows));
            if(p.status==="running"){await delay(25);continue;}
            assert.equal(p.status,"done",p.message);
            assert.equal(p.rows,count);
            assert.equal(p.totalRows,count);
            assert.ok(p.sql);
            if(input.source==="query"&&!input.limit)assert.equal(p.sql,input.sql);
            const response=await request(base+job+"/download",{method:"POST",body:"{}",
                headers:{cookie,"content-type":"application/json","x-node-tools-database":"1"}});
            assert.equal(response.headers.get("content-type"),"application/octet-stream");
            const bytes=Buffer.from(await response.arrayBuffer());
            await api(job+"/progress",{},"POST",400);
            return bytes;
        }
        assert.fail("export timeout");
    }
    await t.test("verified query and filtered table exports",async()=>{
        assert.deepEqual(JSON.parse(await exportFile({...exportInput(manual),limit:9},1)),[{id:"2",title:null}]);
        const explicit=await query("SELECT id FROM items ORDER BY id DESC LIMIT 0, 2");
        assert.deepEqual(JSON.parse(await exportFile({...exportInput(explicit),limit:1},2)),[{id:"2"},{id:"1"}]);
        // Duplicate column names are legal in the result but not in the derived count table.
        const duplicate=await query("SELECT id AS v, title AS v FROM items ORDER BY id");
        assert.deepEqual(JSON.parse(await exportFile(exportInput(duplicate),2)),[
            {v:"1",v_2:"sample"},{v:"2",v_2:null}
        ]);
        const input={source:"table",database:"fixture",table:"items",session,format:"csv",filterColumn:"title",filter:"amp"};
        assert.equal((await exportFile(input,1)).toString(),"\uFEFFid,title\r\n1,sample\r\n");
        assert.equal((await exportFile({...input,format:"xlsx"},1)).toString("ascii",0,2),"PK");
        await query("CREATE TABLE export_rows (id INT PRIMARY KEY, payload VARBINARY(8))");
        const empty=await query("SELECT id FROM export_rows ORDER BY id LIMIT 2 OFFSET 1");
        assert.deepEqual(empty.results[0].columns,[]);
        const writer=randomUUID().replaceAll("-","");
        await api(conn+"query",{session:writer,database:"fixture",sql:"INSERT INTO export_rows WITH RECURSIVE seq AS (SELECT 1 n UNION ALL SELECT n+1 FROM seq WHERE n<601) SELECT n, x'00FF' FROM seq"});
        await api(conn+"session",{session:writer,action:"close"});
        assert.deepEqual(JSON.parse(await exportFile({...exportInput(empty),outputLimit:1},1)),[{id:"2"}]);
        assert.deepEqual(JSON.parse(await exportFile({...exportInput(empty),outputLimit:9},2)),[{id:"2"},{id:"3"}]);
        const table={source:"table",database:"fixture",table:"export_rows",session,format:"json"};
        assert.deepEqual(JSON.parse(await exportFile(table,601)).at(-1),{id:"601",payload:"0x00FF"});
        assert.deepEqual(JSON.parse(await exportFile({...table,limit:503},503)).at(-1),{id:"503",payload:"0x00FF"});
        for(const [suffix,count] of [["",601],[" LIMIT 10, 550",550],[" LIMIT 700 OFFSET 10",591]]){
            const run=await query("SELECT id FROM export_rows ORDER BY id"+suffix+" -- test");
            const url=conn+"query/results/"+run.batchId;
            assert.equal(run.results[0].rows.length,500);
            assert.equal(run.results[0].rows[0][0],suffix?"11":"1");
            assert.equal(run.results[0].totalRows,undefined);
            assert.equal((await api(url,{...replay(run,0),countOnly:true})).totalRows,count);
            const last=await api(url,replay(run,0,2));
            assert.equal(last.rows.length,count-500);
            assert.equal(last.hasNext,false);
            assert.equal(last.rows[0][0],suffix?"511":"501");
        }
        const changing=await query("SELECT id FROM export_rows ORDER BY id");
        const recount=()=>api(conn+"query/results/"+changing.batchId,{...replay(changing,0),countOnly:true});
        assert.equal((await recount()).totalRows,601);
        await query("DELETE FROM export_rows WHERE id=601",writer);
        await api(conn+"session",{session:writer,action:"close"});
        assert.equal((await recount()).totalRows,600);
        await query("DROP TABLE export_rows");
        await api(exportUrl,{...input,threads:7},"POST",400);
        await api(exportUrl,{...input,limit:0},"POST",400);
        const result=await query("SELECT 1; SELECT id,'"+"x".repeat(6000)+"' AS big FROM items ORDER BY id -- trailing comment");
        assert.equal(result.results[1].rows[0][1].kind,"truncated");
        const selected=exportInput(result,1);
        await api(exportUrl,{...selected,sql:"SELECT 1"},"POST",400);
        await api(exportUrl,{...selected,index:0},"POST",400);
        await api(exportUrl,{...selected,sql:"DELETE FROM items"},"POST",400);
        const data=JSON.parse(await exportFile({...selected,limit:1},1));
        assert.deepEqual(data,[{id:"1",big:"x".repeat(6000)}]);
        const many=await query("SELECT a.id FROM items a, items b, items c, items d, items e, items f, items g, items h, items i, items j, items k, items l, items m, items n ORDER BY a.id");
        assert.equal(many.results[0].autoLimit,500);
        const all=JSON.parse(await exportFile(exportInput(many),16384));
        assert.equal(all.length,16384);
        assert.deepEqual(all.slice(8191,8193),[{id:"1"},{id:"2"}]);
        assert.equal(JSON.parse(await exportFile({...exportInput(many),limit:507},507)).length,507);
        const {jobId}=await api(exportUrl,exportInput(many));
        await api(exportUrl+"/"+jobId+"/cancel",{});
        await api(exportUrl+"/"+jobId+"/download",{},"POST",400);
    });
    await t.test("type column diagnostics and DDL hover in a batch and session-bound export",async()=>{
        await query("CREATE TEMPORARY TABLE sku_attr_shop(name varchar(32), type int)");
        await query("INSERT INTO sku_attr_shop VALUES ('test',4)");
        const sql="SELECT id FROM items; SELECT name FROM sku_attr_shop WHERE type = 4 AND name != '中文' GROUP BY name;";
        assert.deepEqual(await api("/databaseManager/query/diagnostics",{sql}),[]);
        const result=await query(sql);
        for(const [word,kind] of [["sku_attr_shop","table"],["type","column"],["name","column"]]){
            const info=await api(conn+"query/hover",{database:"fixture",sql,position:sql.indexOf(word)+1,session});
            assert.equal(info?.kind,kind);
            assert.equal(sql.slice(info.from,info.to),word);
        }
        assert.deepEqual(JSON.parse(await exportFile(exportInput(result,1),1)),[{name:"test"}]);
        await query("DROP TEMPORARY TABLE sku_attr_shop");
        await api(conn+"session",{session,action:"close"});
    });
    const empty=await query("SELECT * FROM items WHERE id=0");
    assert.deepEqual(JSON.parse(await exportFile(exportInput(empty),0)),[]);
    assert.equal(empty.results[0].refreshable,true);
    assert.deepEqual(empty.results[0].columns,[]);
    const cte=await query("WITH t AS (SELECT * FROM items) SELECT * FROM t ORDER BY id");
    assert.equal(cte.results[0].refreshable,true);
    const large=await query("SELECT a.id FROM items a, items b, items c, items d, items e, items f, items g, items h, items i, items j, items k, items l, items m, items n LIMIT 10001");
    const second=await api(conn+"query/results/"+large.batchId+"/refresh",replay(large,0,2));
    assert.equal(second.page,2);
    assert.equal(second.result.rows.length,500);
    assert.equal(second.result.truncated,false);
    assert.equal(second.result.autoLimit,undefined);
    const largeUrl=conn+"query/results/"+large.batchId;
    assert.equal((await api(largeUrl,{...replay(large,0),countOnly:true})).totalRows,10001);
    assert.equal((await api(largeUrl,replay(large,0,21))).rows.length,1);
    const changed=await query("SELECT * FROM items; SET @flag=1; SELECT * FROM items");
    assert.equal(changed.results[0].refreshable,undefined);
    assert.equal(changed.results[0].editIds,undefined);
    await api(conn+"session",{session,action:"close"});
    await api(conn+"query/results/"+changed.batchId+"/refresh",replay(changed,2),"POST",400);
    const editRows=async()=> (await api(conn+"rows"+target+"&previewSession="+session)).rows;
    const change=rows=>({session,rows:rows.map(({editId},i)=>({editId,changes:[{column:1,value:"new-"+i}]}))});
    const multi=(await query("SELECT * FROM items WHERE id=1; SELECT title,id FROM items WHERE id=2")).results;
    for(const [index,set] of multi.entries()){
        const change={session,rows:[{editId:set.editIds[0],changes:[{column:1-index,value:"preview"}]}]};
        assert.match((await api(conn+"cell-edits",{...change,apply:false})).sql,/UPDATE/);
    }
    const longText=(await query("SELECT REPEAT('x',6000)")).results[0].rows[0][0];
    assert.equal(longText.kind,"truncated");
    assert.equal((await api(conn+"cell-text/"+longText.textId+"?session="+session)).text.length,6000);
    const direct=await query("SELECT * FROM items ORDER BY id");
    assert.deepEqual(direct.results[0].editableColumns,[0,1]);
    const next=await api(conn+"query/results/"+direct.batchId+"/refresh",replay(direct,0));
    assert.equal(next.result.readOnly,false);
    assert.deepEqual((await api(conn+"query/results/"+direct.batchId,replay(direct,0,2))).rows,[]);
    const fromQuery=change([{editId:next.result.editIds[0]}]);
    await api(conn+"cell-edits",{...fromQuery,apply:true});
    assert.equal((await query("SELECT title FROM items WHERE id=1")).results[0].rows[0][0],"new-0");
    await query("UPDATE items SET title='sample' WHERE id=1");
    assert.equal((await query("SELECT a.* FROM items a JOIN items b ON a.id=b.id")).results[0].readOnly,true);
    assert.equal((await query("CREATE TEMPORARY TABLE items(id INT PRIMARY KEY,title VARCHAR(32))")).results[0].error,undefined);
    await query("INSERT INTO items VALUES (1,'temp')");
    assert.equal((await query("SELECT * FROM items")).results[0].readOnly,true);
    const temp=(await api(conn+"ddl/reference",{...ref,session})).definition;
    assert.equal(temp.kind,"temporary");
    assert.ok(temp.sourceSession);
    const tempColumn=await api(conn+"ddl/column"+target+"&column=title&temporary=true&session="+session+"&sourceSession="+temp.sourceSession);
    assert.equal(tempColumn.tableKind,"temporary");
    assert.equal((await api(conn+"query/hover",{...ref,position:9,session})).tableKind,"temporary");
    await query("DROP TEMPORARY TABLE items");
    await api(conn+"ddl/column"+target+"&column=title&temporary=true&session="+session+"&sourceSession="+temp.sourceSession,undefined,"GET",409);
    const projected=(await query("SELECT title AS label,id FROM items WHERE id IN (1,2) ORDER BY id DESC")).results[0];
    assert.deepEqual(projected.editableColumns,[0,1]);
    assert.deepEqual(projected.rowSource.schema.columns.map(c=>c.name),["title","id"]);
    assert.deepEqual(projected.rowSource.schema.primaryKey,["id"]);
    const edit=(id,value,apply=true)=>api(conn+"cell-edits",{session,rows:[{editId:id,changes:[{column:0,value}]}],apply});
    await edit(projected.editIds[0],"projected");
    assert.deepEqual((await query("SELECT title FROM items WHERE id=2")).results[0].rows,[["projected"]]);
    await query("UPDATE items SET title=NULL WHERE id=2");
    await query("CREATE TABLE no_pk(title VARCHAR(22), n INT);INSERT INTO no_pk VALUES ('one',NULL),('dup',1),('dup',1)");
    const unkeyed=(await query("SELECT * FROM no_pk ORDER BY title DESC")).results[0];
    const remove=(editId,expected=200,extra={})=>api(conn+"query/delete-row",{session,editId,...extra},"POST",expected);
    await remove(unkeyed.editIds[0],400);
    await edit(unkeyed.editIds[0],"updated");
    await api(conn+"cell-edits",{session,rows:[{editId:unkeyed.editIds[1],changes:[{column:0,value:"wrong"}]}],apply:true},"POST",400);
    assert.deepEqual((await query("SELECT title FROM no_pk ORDER BY title DESC")).results[0].rows,[["updated"],["dup"],["dup"]]);
    await query("DROP TABLE no_pk");
    await query("CREATE TABLE only_unique(code VARCHAR(10) UNIQUE, title VARCHAR(32), extra INT); INSERT INTO only_unique VALUES ('abc','one',1)");
    const unique=(await query("SELECT title,code FROM only_unique")).results[0];
    await edit(unique.editIds[0],"updated");
    assert.deepEqual((await query("SELECT title FROM only_unique")).results[0].rows,[["updated"]]);
    await query("DROP TABLE only_unique");
    const attempt=change(await editRows());
    assert.match((await api(conn+"cell-edits",{...attempt,apply:false})).sql,/UPDATE/);
    await query("UPDATE items SET title='changed' WHERE id=2");
    await api(conn+"cell-edits",{...attempt,apply:true},"POST",400);
    assert.equal((await editRows())[0].cells[1],"sample");
    const valid=change(await editRows());
    await api(conn+"cell-edits",{...valid,apply:true});
    await api(conn+"cell-edits",{...valid,apply:true},"POST",400);
    await query("UPDATE items SET title=IF(id=1,'sample',NULL)");
    await api(conn+"rows"+target,{values:[{column:"id",value:"3"},{column:"title",value:"原始值"}]});
    const tableSession=randomUUID().replaceAll("-","");
    const browsed=async(index=3)=> (await api(conn+"rows"+target+"&previewSession="+tableSession)).rows[index];
    const editBrowsed=({key,editId},value,expected=200)=>api(conn+"rows"+target+"&session="+tableSession,{key,editId,values:[{column:"title",value}]},"PATCH",expected);
    await editBrowsed(await browsed(2),"it's ?");
    assert.deepEqual((await api(conn+"rows"+target)).rows[2].key,["3"]);
    assert.equal((await query("START TRANSACTION; UPDATE items SET title='rollback' WHERE id=3")).pendingTransaction,true);
    await api(conn+"session",{session,action:"rollback"});
    assert.deepEqual((await query("SELECT title FROM items WHERE id=3")).results[0].rows,[["it's ?"]]);
    await query("START TRANSACTION; UPDATE items SET title='committed' WHERE id=3");
    await api(conn+"session",{session,action:"commit"});
    assert.equal((await api(conn+"rows"+target)).rows[2].cells[1],"committed");
    await api(conn+"rows"+target,{values:[{column:"id",value:"4"},{column:"title",value:"discard"}]});
    const deleteBrowsed=({key,editId},expected=200)=>api(conn+"rows/delete"+target+"&session="+tableSession,{key,editId},"POST",expected);
    const original=await browsed();
    await query("DELETE FROM items WHERE id=4; INSERT INTO items VALUES (4,'replacement')");
    await api(conn+"rows/delete"+target,{key:["4"]},"POST",400);
    await editBrowsed(original,"overwrite",400);
    await deleteBrowsed(original,400);
    const replacement=await browsed();
    assert.equal(replacement.cells[1],"replacement");
    await deleteBrowsed({...replacement,key:["3"]},400);
    await deleteBrowsed(replacement);
    await deleteBrowsed(replacement,400);
    for (const command of ["COMMIT AND CHAIN", "ROLLBACK AND CHAIN"]) {
        const chained=await query("BEGIN; "+command+"; UPDATE items SET title='chained' WHERE id=3");
        assert.equal(chained.results.length,3);
        assert.equal(chained.pendingTransaction,true);
        assert.equal((await query("ROLLBACK AND NO CHAIN")).pendingTransaction,false);
        assert.equal((await api(conn+"rows"+target)).rows[2].cells[1],"committed");
    }
    const partialRollback=await query("BEGIN; UPDATE items SET title='pending' WHERE id=3; SAVEPOINT s; ROLLBACK /* partialRollback */ TO SAVEPOINT s");
    assert.equal(partialRollback.results.at(-1).error,undefined);
    assert.equal(partialRollback.pendingTransaction,true);
    const afterPartial=(await query("SELECT title,id FROM items WHERE id=3")).results[0];
    assert.equal((await edit(afterPartial.editIds[0],"after-savepoint")).pendingTransaction,true);
    assert.equal((await query("ROLLBACK")).pendingTransaction,false);
    assert.equal((await api(conn+"rows"+target)).rows[2].cells[1],"committed");
    assert.equal((await query("SELECT COUNT(*) AS count FROM items")).results[0].rowSource,undefined);
    assert.equal((await query("SELECT a.id,b.title FROM items a JOIN items b ON a.id=b.id")).results[0].rowSource,undefined);
    for(const sql of ["SELECT id FROM items HAVING id>0","SELECT id FROM items WHERE id IN (SELECT id FROM items)"]){
        const result=(await query(sql)).results[0];
        assert.equal(result.error,undefined);
        assert.equal(result.rowSource,undefined);
        assert.equal(result.editIds,undefined);
    }
    await query("SET autocommit=0; UPDATE items SET title='uncommitted' WHERE id=3");
    const beforeEdit=(await query("SELECT title,id FROM items WHERE id=3")).results[0];
    assert.equal(beforeEdit.rows[0][0],"uncommitted");
    assert.equal((await edit(beforeEdit.editIds[0],"updated")).pendingTransaction,true);
    assert.equal((await query("SELECT title FROM items WHERE id=3")).results[0].rows[0][0],"updated");
    await api(conn+"session",{session,action:"rollback"});
    await query("SET autocommit=1");
    assert.equal((await query("SELECT title FROM items WHERE id=3")).results[0].rows[0][0],"committed");
    await query("CREATE TABLE no_tx(id INT PRIMARY KEY, title VARCHAR(32)) ENGINE=MyISAM; INSERT INTO no_tx VALUES(1,'sample')");
    const noTx=(await query("SELECT title,id FROM no_tx")).results[0];
    await remove(noTx.editIds[0],400);
    assert.deepEqual((await query("SELECT title FROM no_tx")).results[0].rows,[["sample"]]);
    const nonTxTarget="?database=fixture&table=no_tx&session="+tableSession;
    const nonTxRow=(await api(conn+"rows"+nonTxTarget)).rows[0];
    await api(conn+"rows/delete"+nonTxTarget,{key:nonTxRow.key,editId:nonTxRow.editId});
    assert.equal((await api(conn+"rows"+nonTxTarget)).rows.length,0);
    await query("DROP TABLE no_tx");
    const stale=(await query("SELECT title,id FROM items WHERE id=3")).results[0].editIds[0];
    await editBrowsed(await browsed(2),"changed");
    await remove(stale,400);
    await query("START TRANSACTION");
    const inTransaction=(await query("SELECT title,id FROM items WHERE id=3")).results[0];
    assert.equal((await remove(inTransaction.editIds[0])).pendingTransaction,true);
    await api(conn+"session",{session,action:"rollback"});
    await remove(inTransaction.editIds[0],400);
    const current=(await query("SELECT title,id FROM items WHERE id=3")).results[0].editIds[0];
    await remove(current,400,{session:randomUUID().replaceAll("-","")});
    assert.equal((await remove(current,200,{key:["1"]})).pendingTransaction,false);
    await remove(current,400);
    assert.deepEqual((await api(conn+"rows"+target)).rows.map(r=>r.key),[["1"],["2"]]);
    await query("CREATE TABLE pair_keys(a INT,b INT,v VARCHAR(20),PRIMARY KEY(b,a)); INSERT INTO pair_keys VALUES (1,2,'one'),(1,3,'two')");
    const partial=(await query("SELECT a,v FROM pair_keys")).results[0];
    assert.deepEqual(partial.rowSource.schema.primaryKey,["b","a"]);
    assert.equal(partial.editIds,undefined);
    const keyedPair=(await query("SELECT v,a,b FROM pair_keys WHERE b=2")).results[0];
    await remove(keyedPair.editIds[0]);
    assert.deepEqual((await query("SELECT a,b FROM pair_keys")).results[0].rows,[["1","3"]]);
    await query("DROP TABLE pair_keys");
    await api(conn+"session",{session,action:"close"});
    const locked=await api(db,{name:"restricted",host,port:+mysql,user:"root",password,settings:{readOnly:true,databases:["fixture"]}});
    assert.deepEqual(await api(db+"/"+locked.id+"/search?q=minishop"),{databases:[],matches:[]});
    const restricted=await api(db+"/"+locked.id+"/query",{session,database:"fixture",sql:"SELECT * FROM items"});
    assert.equal(restricted.results[0].readOnly,true);
    assert.equal(restricted.results[0].editIds,undefined);
    assert.deepEqual(restricted.results[0].rowSource.schema.primaryKey,["id"]);
    await api(db+"/"+locked.id+"/query/delete-row",{session,editId:current},"POST",400);
    await api(db+"/"+locked.id+"/rows/delete"+target,{key:["1"]},"POST",400);
    assert.equal((await api(conn+"rows"+target)).rows.length,2);
    const connection={connId:mysqlId};
    const project=await api("/quickSql/projects",{name:"quick",source:"connection",dialect:"mysql",host,port:+mysql,username:"root",password,dbName:"fixture"});
    assert.equal(project.schema.tables[0].name,"items");
    const ddl=await api("/quickSql/projects",{name:"ddl",source:"custom",dialect:"mysql"});
    const parsed=await api("/quickSql/projects/"+ddl.id+"/parse-ddl",{ddl:"CREATE TABLE sample (id INT PRIMARY KEY, name VARCHAR(64));"});
    assert.equal(parsed.schema.tables[0].name,"sample");
    const sqlite=await api("/quickSql/projects",{name:"progress",source:"connection",dialect:"sqlite",sqlitePath:join(dir,"data","reading-progress.db")});
    assert.equal(sqlite.schema.tables[0].name,"document_progress");
    assert.ok((await api("/dbMigrate/databases",{connection})).includes("fixture"));
    await query("CREATE TABLE hidden_data (id INT PRIMARY KEY, secret VARCHAR(30) DEFAULT 'fallback' INVISIBLE); INSERT INTO hidden_data (id,secret) VALUES (1,'preserved')");
    const selection={tables:["items","hidden_data"].map(name=>({name,migrateSchema:true,migrateData:true})),views:[],procedures:[],functions:[],triggers:[],events:[]};
    const job=await api("/dbMigrate/jobs",{source:connection,target:connection,mappings:[{sourceDatabase:"fixture",targetDatabase:"copied",selection}]});
    let progress;
    for(let n=0;n<100;n++){
        await delay(50);progress=await api("/dbMigrate/jobs/"+job.jobId);
        if(!["running","pending"].includes(progress.status))break;
    }
    assert.equal(progress.status,"completed",JSON.stringify(progress.logs?.slice(-3)));
    assert.deepEqual((await api(conn+"rows?database=copied&table=items")).rows.map(row=>row.cells),[["1","sample"],["2",null]]);
    assert.deepEqual((await query("SELECT id,secret FROM copied.hidden_data")).results[0].rows,[["1","preserved"]]);
    assert.equal(cache.exitCode,null);
    execFileSync("redis-cli",["-h",host,"-p",redis,"SET","sample:key","ready"]);
    const redisId=(await api("/redis/connections",{name:"redis",host,port:+redis})).id;
    const r="/redis/connections/"+redisId+"/";
    assert.ok((await api(r+"overview")).version);
    assert.equal((await api(r+"keys/scan-tree",{})).nodes[0].name,"sample");
    assert.equal((await api(r+"keys/detail?key=sample:key")).value,"ready");
    const write=(op,data)=>api(r+"keys"+op,data);
    await write("",{key:"demo",type:"string",value:"first",ttl:120});
    await write("/update",{key:"demo",value:"second",ttl:120});
    assert.equal((await api(r+"keys/detail?key=demo")).value,"second");
    const targets=[{connectionId:redisId,db:0}];
    const batch=writes=>api("/redis/batch",{targets,deletes:[],writes});
    assert.deepEqual((await batch([{key:"demo",type:"string",value:"third"}])).results[0].written,["demo"]);
    assert.ok((await api(r+"keys/ttl?key=demo")).ttl>0);
    const writeHash={key:"demo",type:"hash",value:{name:"text"}};
    assert.equal((await batch([writeHash])).mismatches.length,1);
    assert.equal((await api("/redis/batch/force",{items:[{...targets[0],write:writeHash}]})).results[0].ok,true);
    await write("/hash/field",{key:"demo",field:"city",value:"杭州"});
    assert.equal((await api(r+"keys/detail?key=demo")).value.city,"杭州");
    for(const [type,value,op,change] of [
        ["list",["a"],"list/item",{value:"b"}],
        ["set",["a"],"set/member",{member:"b"}],
        ["zset",[{member:"a",score:1}],"zset/member",{member:"b",score:2}]
    ]){
        const key="group:"+type;
        await write("",{key,type,value});
        await write("/"+op,{key,...change});
        assert.equal((await api(r+"keys/detail?key="+key)).value.length,2);
        await write("/"+op+"/delete",{key,...change});
        assert.equal((await api(r+"keys/detail?key="+key)).value.length,1);
    }
    await write("/ttl",{key:"demo",ttl:30});
    await write("/delete",{key:"demo"});
    assert.equal((await api(r+"keys/ttl?key=demo")).exists,false);
    assert.equal((await write("/delete-folder",{prefixPath:["group"]})).deleted,3);
});

const pgBin=process.env.SUPER_TOOLBOX_PG_BIN??process.env.NODE_TOOLS_PG_BIN;
test("Quick SQL introspects PostgreSQL public tables and references",{skip:!pgBin,timeout:45000},async t=>{
    const bin=pgBin;
    const dir=await mkdtemp("/tmp/nt-pg-");
    const data=join(dir,"cluster"), password=randomUUID(), pw=join(dir,"password");
    const pgPort=await port();
    const pg=(cmd,args)=>execFileSync(join(bin,cmd),args,{cwd:dir,stdio:"pipe"});
    let started=false,svc;
    t.after(async()=>{
        if(svc?.exitCode===null){const done=once(svc,"exit");svc.kill();await done;}
        if(started)pg("pg_ctl",["-D",data,"-m","fast","-w","stop"]);
        await rm(dir,{recursive:true,force:true});
    });
    await writeFile(pw,password,{mode:0o600});
    pg("initdb",["-D",data,"-U","fixture","--auth=scram-sha-256","--pwfile="+pw,"--locale=C","--encoding=UTF8"]);
    pg("pg_ctl",["-D",data,"-l",join(dir,"pg.log"),"-o","-k "+dir+" -h 127.0.0.1 -p "+pgPort,"-w","start"]);
    started=true;
    const {Client}=await import("pg");
    const client=new Client({host:"127.0.0.1",database:"postgres",user:"fixture",password,port:+pgPort});
    await client.connect();
    try{
        await client.query("CREATE TABLE parent(id INT PRIMARY KEY);CREATE TABLE child(id INT PRIMARY KEY,parent_id INT REFERENCES parent(id))");
    }finally{await client.end();}
    const {service,base,request}=await startStandalone(dir);
    svc=service;
    const body={name:"sample",source:"connection",dialect:"pgsql",host:"127.0.0.1",port:+pgPort,username:"fixture",password,dbName:"postgres"};
    const packet=await (await request(base+"/quickSql/projects",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)})).json();
    assert.equal(packet.code,200,packet.message);
    const tables=packet.result.schema.tables;
    assert.deepEqual(tables.map(t=>t.name).sort(),["child","parent"]);
    const child=tables.find(t=>t.name==="child");
    assert.deepEqual(child.primaryKey,["id"]);
    assert.equal(child.foreignKeys[0].refTable,"parent");
    assert.deepEqual(child.foreignKeys[0].columns,["parent_id"]);
});
