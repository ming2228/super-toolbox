import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startStandalone} from "./standalone.mjs";

test("root Git MCP reuses the Git workspace and enforces snapshot and remote guards", async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(),"toolbox-git-mcp-")));
    const env = {...process.env,GIT_CONFIG_GLOBAL:join(dir,"empty.gitconfig"),GIT_CONFIG_NOSYSTEM:"1",
        GIT_AUTHOR_NAME:"Test",GIT_AUTHOR_EMAIL:"test@example.invalid",GIT_COMMITTER_NAME:"Test",
        GIT_COMMITTER_EMAIL:"test@example.invalid",GIT_TERMINAL_PROMPT:"0"};
    const {base,request,service} = await startStandalone(dir,{env});
    t.after(async ()=>{
        if (service.exitCode===null) {
            const done=once(service,"exit");
            service.kill();
            await done;
        }
        await rm(dir,{recursive:true,force:true});
    });
    const git = (cwd,...args)=>execFileSync("git",args,{cwd,env,stdio:"pipe",encoding:"utf8"}).trim();
    const source=join(dir,"source"), url=join(dir,"bare.git"), path=join(dir,"测试 repo");
    git(dir,"init","-b","main",source);
    git(source,"commit","--allow-empty","-m","first");
    const first=git(source,"rev-parse","HEAD");
    git(dir,"clone","--bare",source,url);
    git(source,"remote","add","origin",url);
    const settings = async (suffix,method,body)=>{
        const res=await request(base+"/mcpSettings/keys"+suffix,{method,headers:{
            "content-type":"application/json","x-node-tools-mcp-settings":"1"
        },body:JSON.stringify(body)});
        const data=await res.json();
        assert.equal(data.code,200,data.message);
        return data.result;
    };
    const {token,key}=await settings("","POST",{name:"git",permissions:["git"]});
    const rpc = async (name,args={})=>{
        const response = await fetch(base+"/mcp",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},
            body:JSON.stringify({jsonrpc:"2.0",id:1,method:name?"tools/call":"tools/list",params:{name,arguments:args}})});
        assert.equal(response.status,200);
        const packet=await response.json();
        assert.equal(packet.gitRequest,undefined);
        return packet;
    };
    const run = async (name,args={})=>{
        const {result,error}=await rpc("git_"+name,args);
        assert.ok(result && !result.isError,name+" "+JSON.stringify(error??result?.content));
        return result.structuredContent;
    };
    const names = (await rpc()).result.tools.map(t=>t.name);
    assert.ok(names.length>35 && names.every(name=>name.startsWith("git_")));
    assert.ok(!names.some(name=>/credentials|ssh|environment|reveal|exec/.test(name)));
    const repo=await run("clone",{url,path});
    const ref={repoId:repo.id};
    const call=(name,args)=>run(name,{...ref,...args});
    assert.equal((await run("list_repos")).items[0].path,path);
    assert.equal((await call("rename_repo",{name:"fixture"})).name,"fixture");
    assert.equal((await call("overview")).worktrees.length,1);
    assert.equal((await call("branches")).current,"main");
    const status = await call("status");
    assert.equal(status.head,first);
    assert.equal((await rpc("git_status",{...ref,gitAdmin:true})).error.code,-32602);
    assert.equal((await rpc("git_commit",{...ref,action:"push"})).error.code,-32602);
    assert.equal((await rpc("git_status",{...ref,worktree:source})).result.isError,true);
    const file="文档.txt";
    const longText="滚动测试🧪".repeat(18000);
    await writeFile(join(path,file),longText);
    const page=await call("diff",{path:file});
    assert.ok(page.nextCursor);
    let complete=page.jsonFragment, next=page.nextCursor;
    while (next) {
        const part=await call("diff",{path:file,cursor:next});
        assert.equal(part.offset,complete.length);
        complete+=part.jsonFragment;
        next=part.nextCursor;
    }
    assert.ok(JSON.parse(complete).value.includes(longText));
    await writeFile(join(path,file),"sample\n");
    assert.equal((await rpc("git_diff",{...ref,path:file,cursor:page.nextCursor})).result.isError,true);
    assert.match((await call("diff",{path:file})).value,/sample/);
    const body={...ref,title:"record",paths:[file],stagedOnly:false};
    assert.equal((await rpc("git_commit",{...body,version:status.version})).result.isError,true);
    assert.equal(git(path,"rev-parse","HEAD"),first);
    const {hash}=await call("commit",{...body,version:(await call("status")).version});
    assert.equal((await call("log")).commits[0].hash,hash);
    assert.equal((await call("commit_files",{hash})).items[0].path,file);
    assert.match((await call("commit_diff",{hash,path:file})).value,/sample/);
    assert.match((await call("compare",{from:first,to:hash,path:file})).value,/sample/);
    const guard={branch:"main",head:hash};
    const ops=await call("operations");
    assert.equal(ops.current,"main");
    await call("branch_create",{...guard,source:"main",sourceHead:hash,name:"feature"});
    await call("switch",{branch:"feature"});
    await writeFile(join(path,file),"stash changes\n");
    await call("stash_push",{branch:"feature",head:hash,version:(await call("status")).version});
    const stash=(await call("stash_list")).stashes[0];
    assert.equal((await call("stash_files",{hash:stash.hash})).files[0].path,file);
    await call("stash_pop",{branch:"feature",head:hash,index:stash.index,hash:stash.hash});
    assert.equal(await readFile(join(path,file),"utf8"),"stash changes\n");
    await call("discard",{path:file,version:(await call("status")).version});
    assert.equal(await readFile(join(path,file),"utf8"),"sample\n");
    const target={remote:"origin",url}, push={...target,branch:"feature",head:hash,current:"feature"};
    assert.equal((await rpc("git_push",{...ref,...push,confirm:"origin/main"})).result.isError,true);
    await call("push",{...push,confirm:"origin/feature"});
    assert.equal(git(url,"rev-parse","feature"),hash);
    await call("switch",{branch:"main"});
    await call("fetch",target);
    const state=await call("remotes");
    assert.deepEqual(state.remotes,[{name:"origin",url}]);
    assert.equal(state.auth,undefined);
    const remove={...target,branch:"feature",confirm:"origin/feature"};
    assert.equal((await rpc("git_remote_delete_branch",{...ref,...remove,hash:first})).result.isError,true);
    await call("remote_delete_branch",{...remove,hash});
    assert.equal(git(url,"branch","--list","feature"),"");
    await call("branch_delete",{...guard,source:"feature",sourceHead:hash});
    await call("branch_create",{...guard,source:"main",sourceHead:hash,name:"topic"});
    await call("switch",{branch:"topic"});
    await writeFile(join(path,file),"topic change\n");
    const topic=await call("commit",{...body,title:"topic",version:(await call("status")).version});
    await call("switch",{branch:"main"});
    await writeFile(join(path,file),"main change\n");
    await call("commit",{...body,title:"main",version:(await call("status")).version});
    assert.equal((await call("merge",{branch:"topic",targetBranch:"main"})).status,"conflicts");
    const conflict=await call("conflict",{path:file});
    await call("conflict_resolve",{path:file,version:conflict.version,choice:"theirs"});
    const merge=await call("commit",{...body,title:"merge",version:(await call("status")).version,stagedOnly:true});
    assert.equal(await readFile(join(path,file),"utf8"),"topic change\n");
    await call("reset",{...guard,head:merge.hash,mode:"hard",discardChanges:true,hash});
    await call("cherry_pick",{...guard,hash:topic.hash});
    const picked=git(path,"rev-parse","HEAD");
    await call("revert",{...guard,head:picked,hash:picked});
    assert.equal(await readFile(join(path,file),"utf8"),"sample\n");
    await call("reset",{...guard,head:git(path,"rev-parse","HEAD"),mode:"hard",discardChanges:true,hash});
    await call("push",{...target,current:"main",branch:"main",head:hash,confirm:"origin/main"});
    git(source,"pull","--ff-only","origin","main");
    git(source,"commit","--allow-empty","-m","remote");
    git(source,"push","origin","main");
    await call("pull",{...target,current:"main",branch:"main",head:hash});
    const current=git(source,"rev-parse","HEAD");
    assert.equal(git(path,"rev-parse","HEAD"),current);
    const reset={...ref,branch:"main",head:current,mode:"hard",hash};
    assert.equal((await rpc("git_reset",reset)).result.isError,true);
    await call("reset",{...reset,discardChanges:true});
    assert.equal(git(path,"rev-parse","HEAD"),hash);
    await call("remove_repo");
    assert.equal((await run("list_repos")).items.length,0);
    assert.equal((await run("add_repo",{path})).path,path);
    await settings("/"+key.id,"PATCH",{permissions:["strings"]});
    assert.equal((await rpc("git_list_repos")).error.code,-32602);
});
