import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, mkdir, readFile, realpath, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {startStandalone} from "./standalone.mjs";

test("Git submodule selection, discard and pointer commits", async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "toolbox-submodule-")));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const env = {...process.env, GIT_CONFIG_GLOBAL:join(dir,"empty"), GIT_CONFIG_NOSYSTEM:"1",
        GIT_AUTHOR_NAME:"Tester", GIT_AUTHOR_EMAIL:"test@example.invalid",
        GIT_COMMITTER_NAME:"Tester", GIT_COMMITTER_EMAIL:"test@example.invalid"};
    for (const key of ["GIT_DIR","GIT_COMMON_DIR","GIT_WORK_TREE","GIT_INDEX_FILE","GIT_OBJECT_DIRECTORY"]) delete env[key];
    const {service,base,request} = await startStandalone(dir,{env});
    t.after(async()=>{
        if (service.exitCode!==null || service.signalCode) return;
        const exit=once(service,"exit");
        service.kill();
        await exit;
    });
    const repo=join(dir,"parent"), source=join(dir,"source"), path="nested/child one", child=join(repo,path);
    const git=(cwd,...args)=>execFileSync("git",args,{cwd,env,encoding:"utf8",stdio:"pipe"}).trim();
    const parent=(...args)=>git(repo,...args);
    const sub=(...args)=>git(child,...args);
    git(dir,"init","-b","main",source);
    git(dir,"init","-b","main",repo);
    const hashes=[];
    for (const text of ["first","second","third"]) {
        await writeFile(join(source,"file"),text);
        if (text==="first") await writeFile(join(source,".gitignore"),"local.txt\n");
        if (text==="third") {
            await writeFile(join(source,"local.txt"),"tracked");
            git(source,"add","-f","local.txt");
        }
        git(source,"add","file",".gitignore");
        git(source,"commit","-m",text);
        hashes.push(git(source,"rev-parse","HEAD"));
    }
    const [first,second,third]=hashes;
    parent("-c","protocol.file.allow=always","submodule","add",source,path);
    parent("commit","-m","add submodule");
    const checkout=hash=>sub("checkout","--detach",hash);
    checkout(first);
    let route=base+"/git/repos";
    async function api(url,body,code=200) {
        const response=await request(route+url,{method:body?"POST":"GET",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
        const packet=await response.json();
        assert.equal(packet.code,code,url+" "+JSON.stringify(packet));
        return packet.result;
    }
    const added=await api("",{path:repo});
    const list=()=>api("/selection");
    const discard=(version,code)=>api("/discard",{path,version},code);
    const commit=(version,stagedOnly=false,code)=>api("/commit",{paths:[path],version,stagedOnly,title:"pointer"},code);
    const diff="/selection/diff?preview=1&path="+encodeURIComponent(path);
    route+="/"+added.id;
    const initial=await list();
    assert.equal(initial.files[0].submodule.current,first);
    const preview=await api(diff);
    assert.equal(preview.submodulePath,child);
    assert.equal(preview.fingerprint,first);
    assert.match(preview.text,/^当前子模块相对父仓库指定版本，落后 2 个提交/);
    assert.match(preview.text,/父仓库指定版本独有的提交\n\w+ third\n\w+ second/);
    assert.doesNotMatch(preview.text,/移除|删除|^[-+] /m);
    sub("commit","--allow-empty","-m","child-only");
    const diverged=(await api(diff)).text;
    assert.match(diverged,/领先 1 个提交，落后 2 个提交/);
    assert.match(diverged,/当前版本独有的提交\n\w+ child-only/);
    checkout(first);
    route=base+"/git/repos";
    const registered=await api("",{path:preview.submodulePath});
    assert.equal(registered.path,child);
    const overview=await api("/"+registered.id+"/overview");
    assert.equal(overview.worktrees[0].path,child);
    assert.equal(overview.worktrees[0].detached,true);
    const nav="/"+registered.id+"/submodules";
    assert.deepEqual((await api(nav)).parent,{root:repo,name:path,target:third});
    const guard={target:third,head:first,branch:null};
    await api(nav+"/checkout",{...guard,target:second},409);
    await api(nav+"/checkout",{...guard,branch:"main"},409);
    await writeFile(join(child,"pending"),"keep");
    await api(nav+"/checkout",guard,400);
    assert.equal(await readFile(join(child,"pending"),"utf8"),"keep");
    await rm(join(child,"pending"));
    sub("checkout","-b","topic");
    parent("add",path);
    await api(nav+"/checkout",{...guard,branch:"topic"});
    assert.equal(sub("rev-parse","HEAD"),third);
    assert.equal(sub("rev-parse","topic"),first);
    assert.equal(sub("branch","--show-current"),"");
    assert.equal(parent("rev-parse",":"+path),first);
    parent("restore","--staged","--",path);
    assert.equal(parent("status","--porcelain"),"");
    assert.deepEqual((await api("/"+added.id+"/submodules")).children,[{name:path,root:child}]);
    sub("checkout","main");
    await api(nav+"/checkout",{target:third,head:third,branch:"main"});
    assert.equal(sub("branch","--show-current"),"");
    checkout(first);
    route+="/"+added.id;

    const revision=await api("/revision");
    checkout(second);
    assert.notEqual((await api("/revision")).worktree,revision.worktree);
    await discard(initial.version,409);
    await commit(initial.version,false,409);
    assert.equal(sub("rev-parse","HEAD"),second);
    await writeFile(join(repo,"other"),"keep");
    parent("add","other");
    await writeFile(join(child,"local.txt"),"ignored local data");
    await discard((await list()).version,400);
    assert.equal(await readFile(join(child,"local.txt"),"utf8"),"ignored local data");
    assert.equal(sub("rev-parse","HEAD"),second);
    await rm(join(child,"local.txt"));
    await writeFile(join(repo,"temp"),"untracked");
    await api("/discard",{version:(await list()).version,paths:["temp",path]});
    await assert.rejects(readFile(join(repo,"temp")),{code:"ENOENT"});
    assert.equal(sub("rev-parse","HEAD"),third);
    assert.equal(parent("diff","--cached","--name-only"),"other");

    checkout(first);
    parent("add",path);
    checkout(second);
    const staged=(await api(diff+"&stagedOnly=1")).text;
    assert.match(staged,/当前子模块相对父仓库指定版本，落后 1 个提交/);
    assert.match(staged,/已暂存版本相对父仓库指定版本，落后 2 个提交/);
    await discard((await list()).version);
    assert.equal(sub("rev-parse","HEAD"),third);
    assert.equal(parent("rev-parse",":"+path),third);
    assert.equal(parent("diff","--cached","--name-only"),"other");

    checkout(first);
    parent("add",path);
    checkout(second);
    await commit((await list()).version,true);
    assert.equal(parent("rev-parse","HEAD:"+path),first);
    assert.equal(sub("rev-parse","HEAD"),second);
    assert.match((await api(diff)).text,/^当前子模块相对父仓库指定版本，领先 1 个提交/);
    await commit((await list()).version);
    assert.equal(parent("rev-parse","HEAD:"+path),second);
    assert.equal(parent("diff","--cached","--name-only"),"other");

    checkout(first);
    const many=join(repo,"many");
    await mkdir(many);
    for (let i=0;i<2001;i++) await writeFile(join(many,String(i)),"");
    const large=await api("/selection?browse=1");
    assert.match(large.version,/^list:/);
    const prepare=(fingerprint,code)=>api("/selection/prepare",{
        paths:[path],version:large.version,previews:[[path,fingerprint]]
    },code);
    const ready=await prepare(first);
    checkout(third);
    await prepare(first,409);
    await discard(ready.version,409);
    assert.equal(sub("rev-parse","HEAD"),third);
    await discard((await prepare(third)).version);
    assert.equal(sub("rev-parse","HEAD"),second);
    await rm(many,{recursive:true,force:true});

    await writeFile(join(child,"new"),"temporary");
    assert.match((await api(diff)).text,/^当前子模块与父仓库指定版本一致/);
    await rm(join(child,"new"));
    checkout(first);
    for (const name of ["new","file"]) {
        await writeFile(join(child,name),"preserve");
        const state=await list();
        assert.match((await api(diff)).text,/子模块内有/);
        await discard(state.version,400);
        await api("/discard",{version:state.version,paths:["other",path]},400);
        assert.equal(parent("show",":other"),"keep");
        await commit(state.version,false,400);
        assert.equal(sub("rev-parse","HEAD"),first);
        assert.equal(await readFile(join(child,name),"utf8"),"preserve");
        if (name==="new") await rm(join(child,name));
    }
    sub("add","file");
    await discard((await list()).version,400);
    assert.equal(sub("show",":file"),"preserve");
    assert.equal(parent("diff","--cached","--name-only"),"other");
});
