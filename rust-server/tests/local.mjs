import {test} from "node:test";
import assert from "node:assert/strict";
import {spawn,execFileSync} from "node:child_process";
import {once} from "node:events";
import {symlink,mkdtemp,mkdir,readFile,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {createServer} from "node:http";

test("batch downloads preserve existing files and Git uses isolated repository",async t=>{
    const dir=await mkdtemp(join(tmpdir(),"node-tools-local-"));
    const repo=join(dir,"repo");
    await mkdir(repo);
    await writeFile(join(dir,"index.html"),"ok");
    const env={...process.env,NODE_TOOLS_WEB:dir,NODE_TOOLS_DATA:dir,NODE_TOOLS_BIND:"127.0.0.1:0",GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
    delete env.NODE_TOOLS_IMPORT_SQLITE;
    const service=spawn(process.env.NODE_TOOLS_TEST_BIN||"rust-server/target/debug/node-tools-server",[],{env,stdio:["ignore","pipe","inherit"]});
    const echo=createServer((req,res)=>{res.setHeader("Content-Disposition",'attachment; filename="../example.txt"');res.end("ok");});
    t.after(async()=>{
        echo.close();
        if(service.exitCode===null){const done=once(service,"exit");service.kill();await done;}
        await rm(dir,{recursive:true,force:true});
    });
    const [line]=await Promise.race([once(service.stdout,"data"),once(service,"exit").then(()=>{throw Error("startup failed")})]);
    const base=String(line).trim().split(" ").at(-1);
    async function api(path,body){
        const r=await fetch(base+path,{method:body?"POST":"GET",headers:{"content-type":"application/json"},body:JSON.stringify(body)});
        const packet=await r.json();assert.equal(packet.code,200,path+" "+packet.message);return packet.result;
    }
    const sharp=(await import("sharp")).default;
    const sample=await sharp({create:{width:8,height:4,channels:4,background:"#112233"}}).png().toBuffer();
    const form=new FormData();
    form.append("file",new Blob([sample],{type:"image/png"}),"test.png");
    const send=async path=>{
        const v=await (await fetch(base+path,{method:"POST",body:form})).json();
        assert.equal(v.code,200,v.message);return v.result;
    };
    const palette=await send("/imageTools/colors/preview");
    assert.deepEqual(palette.preview.data.slice(0,4),[17,34,51,255]);
    const batch=await api("/imageTools/batches",{settings:{operation:"resize",resize:{mode:"width",width:4}},outputDirectory:dir});
    const route="/imageTools/batches/"+batch.id;
    await send(route+"/files");
    await send(route+"/files");
    let status=await api(route+"/start",{});
    for(let i=0;i<80&&status.status!=="completed";i++){await delay(30);status=await api(route);}
    assert.equal(status.succeeded,2,JSON.stringify(status));
    assert.equal((await sharp(join(dir,"test_1.png")).metadata()).height,2);
    const account=await api("/tencentCos/connections",{name:"fixture",secretId:"testid",secretKey:"testkey"});
    assert.equal((await api("/tencentCos/connections"))[0].id,account.id);
    assert.equal((await api("/tencentCos/imageConvertConfig")).format,"none");
    const addr=await api("/tencentCos/url",{connectionId:account.id,Bucket:"demo-1250000000",Region:"ap-shanghai",Key:"中文 a.txt",Sign:true});
    assert.match(addr.Url,/q-signature=[0-9a-f]{40}/);
    form.append("convert",JSON.stringify({format:"webp"}));
    const preview=await fetch(base+"/tencentCos/previewConvert",{method:"POST",body:form});
    assert.equal(preview.headers.get("content-type"),"image/webp");
    const svg=new FormData();
    svg.append("file",new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>']),"box.svg");
    const icons=async path=>fetch(base+"/iconfont/"+path,{method:"POST",body:svg});
    const info=await (await icons("preview")).json();
    assert.equal(info.result?.codepoints.box,"e600",info.message);
    const archive=await icons("build");
    assert.equal(archive.headers.get("content-type"),"application/zip");
    await writeFile(join(dir,"icons.zip"),Buffer.from(await archive.arrayBuffer()));
    const ttf=execFileSync("unzip",["-p",join(dir,"icons.zip"),"iconfont.ttf"]);
    const text=new FormData();text.append("font",new Blob([ttf]),"box.ttf");text.append("text",String.fromCharCode(0xe600));
    const rendered=await (await fetch(base+"/iconfont/text-to-svg",{method:"POST",body:text})).json();
    assert.match(rendered.result?.svg??"",/<path/,rendered.message);
    const root=join(dir,"shared"),inbox=join(dir,"inbox");
    await mkdir(root);await mkdir(inbox);
    await writeFile(join(root,"clip.mp4"),"fixture");
    await symlink(dir,join(root,"outside"));
    const local="/localFiles/";
    const p=await api(local+"projects",{name:"local",route:"fixture",folders:[{alias:"root",name:"folder",rootPath:root}]});
    assert.equal(p.enabled,false);
    await api(local+"projects/"+p.id+"/enabled",{enabled:true});
    assert.equal((await api(local+"fixture/root")).entries.length,1);
    assert.equal((await (await fetch(base+local+"fixture/root/outside/index.html")).json()).success,false);
    const range=await fetch(base+local+"download/fixture/root/clip.mp4",{headers:{Range:"bytes=1-3"}});
    assert.equal(range.status,206);assert.equal(await range.text(),"ixt");
    const media={projectId:p.id,path:"root/clip.mp4"};
    const mediaItem=await api(local+"meta/resolve",media);
    await api(local+"meta/progress",{...media,contentMd5:mediaItem.contentMd5,position:5,duration:30});
    assert.equal((await api(local+"meta/recent?projectId="+p.id))[0].position,5);
    if(env.NODE_TOOLS_FFMPEG){
        const file=join(root,"actual.mp4");
        execFileSync(env.NODE_TOOLS_FFMPEG,["-v","error","-f","lavfi","-i","color=red:s=160x96:r=10:d=3","-c:v","libx264",file]);
        const [cover]=await api(local+"meta/ensure-covers",{projectId:p.id,paths:["root/actual.mp4"]});
        assert.ok(cover?.hasCover);
        const image=await fetch(base+cover.coverUrl);
        assert.equal((await sharp(Buffer.from(await image.arrayBuffer())).metadata()).format,"jpeg");
        for(const transcode of [0,1]){
            const stream=await fetch(base+local+"remux/fixture/root/actual.mp4?t=0.25&transcode="+transcode);
            assert.equal(stream.headers.get("content-type"),"video/mp4");
            const bytes=Buffer.from(await stream.arrayBuffer());
            assert.equal(bytes.toString("ascii",4,8),"ftyp");
            execFileSync(env.NODE_TOOLS_FFMPEG,["-v","error","-i","pipe:0","-f","null","-"],{input:bytes});
        }
    }
    const zip=await api(local+"zip-jobs",{project:"fixture",path:"root"});
    const zipPath=local+"zip-jobs/"+zip.jobId;
    let current=zip;
    for(let i=0;i<50&&current.status==="running";i++){await delay(30);current=await api(zipPath);}
    assert.equal(current.status,"ready");
    assert.equal((await fetch(base+zipPath+"/file")).headers.get("content-type"),"application/zip");
    await api(local+"inbox/settings",{storagePath:inbox,password:"temporary-only"});
    await api(local+"inbox/enable",{});
    const login=await api(local+"inbox/login",{password:"temporary-only"});
    const upload=async token=>(await (await fetch(base+local+"inbox/upload",{method:"POST",headers:{authorization:"Bearer "+token},body:form})).json());
    assert.equal((await upload("bad")).code,401);
    assert.equal((await upload(login.token)).code,200);
    assert.equal((await api(local+"inbox/list"))[0].name,"test.png");
    const ticket=await api(local+"inbox/qr-ticket",{});
    assert.ok(ticket.expiresAt>Date.now() && ticket.expiresAt<=Date.now()+120000);
    assert.equal((await upload(ticket.token)).code,401);
    const redeem=async ticket=>(await fetch(base+local+"inbox/login",{
        method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({ticket})
    })).json();
    const attempts=await Promise.all([redeem(ticket.token),redeem(ticket.token)]);
    assert.deepEqual(attempts.map(a=>a.code).sort(),[200,401]);
    const session=attempts.find(a=>a.code===200).result;
    assert.equal((await upload(session.token)).code,200);
    const pending=await api(local+"inbox/qr-ticket",{});
    await api(local+"inbox/disable",{});
    await api(local+"inbox/enable",{});
    assert.equal((await upload(login.token)).code,401);
    assert.equal((await upload(session.token)).code,401);
    assert.equal((await redeem(pending.token)).code,401);
    echo.listen(0,"127.0.0.1");
    await once(echo,"listening");
    const url="http://127.0.0.1:"+echo.address().port+"/one";
    await writeFile(join(dir,"example.txt"),"original");
    let job=await api("/batchDownload/jobs",{input:JSON.stringify([url,url+"?1,2"]),outputDirectory:dir});
    for(let i=0;i<80&&job.status!=="completed";i++){await delay(30);job=await api("/batchDownload/jobs/"+job.id);}
    assert.equal(job.succeeded,2);
    assert.equal(await readFile(join(dir,"example.txt"),"utf8"),"original");
    assert.equal(await readFile(join(dir,"example_2.txt"),"utf8"),"ok");
    const git=(...args)=>execFileSync("git",args,{cwd:repo,env,stdio:"pipe"});
    git("init","-b","main");
    git("config","user.name","Test");
    git("config","user.email","test@example.invalid");
    git("config","core.hooksPath","/dev/null");
    await writeFile(join(repo,"demo.txt"),"one\n");
    git("add","demo.txt");git("commit","-m","fixture");
    const profile=await api("/git/repos",{path:repo});
    const path="/git/repos/"+profile.id;
    assert.equal((await api(path+"/overview")).degraded,false);
    assert.equal((await api(path+"/branches")).current,"main");
    assert.equal((await api(path+"/log")).commits[0].subject,"fixture");
    await writeFile(join(repo,"demo.txt"),"two\n");
    assert.match(await api(path+"/changes/diff?path=demo.txt"),/two/);
    const {hash}=await api(path+"/commit",{title:"changed"});
    const patch=await api(path+"/commits/"+hash+"/patch");
    assert.match(Buffer.from(patch.base64,"base64").toString(),/two/);
});

test("macOS binary Word preview matches Node and preserves the uploaded file name", {skip:process.platform!=="darwin"},async t=>{
    const dir=await mkdtemp(join(tmpdir(),"nt-word-"));
    await writeFile(join(dir,"index.html"),"ok");
    const env={...process.env,NODE_TOOLS_WEB:dir,NODE_TOOLS_DATA:dir,NODE_TOOLS_BIND:"127.0.0.1:0"};
    delete env.NODE_TOOLS_IMPORT_SQLITE;
    const service=spawn(process.env.NODE_TOOLS_TEST_BIN||"rust-server/target/debug/node-tools-server",[],{env,stdio:["ignore","pipe","inherit"]});
    t.after(async()=>{
        if(service.exitCode===null){const closed=once(service,"exit");service.kill();await closed;}
        await rm(dir,{recursive:true,force:true});
    });
    const [line]=await Promise.race([once(service.stdout,"data"),once(service,"exit").then(()=>{throw Error("startup failed")})]);
    const base=String(line).trim().split(" ").at(-1);
    const WordExtractor=(await import("word-extractor")).default;
    const input="中文文档 & <Test>\n换行\n\n下一段";
    const bytes=execFileSync("textutil",["-convert","doc","-stdin","-stdout","-format","txt"],{input});
    assert.equal((await new WordExtractor().extract(bytes)).getBody().trim(),input);
    const form=new FormData();
    form.append("file",new Blob([bytes]),"文档.doc");
    const result=await (await fetch(base+"/documentViewer/doc-to-html",{method:"POST",body:form})).json();
    assert.deepEqual(result.result,{html:"<p>中文文档 &amp; &lt;Test&gt;<br/>换行</p>\n<p>下一段</p>",filename:"文档.doc"});
});
