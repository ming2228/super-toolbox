// Run with Playwright on NODE_PATH, Chrome and two independently built servers.
// UI fixture uses the actual two components. Database catalog data and the draft sink are
// stubbed. Authentication and parser responses come from isolated services.
import {build, loadConfigFromFile} from "vite";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {createServer, get} from "node:http";
import {once} from "node:events";
import {cp, mkdtemp, rm, readFile} from "node:fs/promises";
import {join,resolve} from "node:path";
import {tmpdir} from "node:os";
import {execFileSync} from "node:child_process";
import {setTimeout as sleep} from "node:timers/promises";
import assert from "node:assert/strict";
import {startStandalone} from "../../rust-server/tests/standalone.mjs";
const {chromium}=createRequire(import.meta.url)("playwright");
const current=fileURLToPath(new URL("..",import.meta.url));
const [oldRoot,oldBinary,newBinary]=process.argv.slice(2);
const sql="SELECT COUNT(*) FROM orders WHERE amount > 0";
const java="class Item { java.util.Map<String, Integer> costs; }";
const temp=await mkdtemp(join(tmpdir(),"parser-ui-"));
const entry=`
import {createRoot} from "react-dom/client";
import {App} from "antd";
import Java from "./src/pages/CodeConvertPage.tsx";
import Console from "./src/components/DatabaseQueryConsole.tsx";
import manager from "./src/http/databaseManager.ts";
import {useDatabaseConsoleDrafts} from "./src/components/useDatabaseConsoleDrafts.ts";
const old=manager.queryDiagnostics;
manager.queryDiagnostics=async(...args)=>{
 const res=await old(...args);
 if(res.success)window.done.push(res.result);
 return res;
};
const noop=()=>{};
function Fixture(){
 const drafts=useDatabaseConsoleDrafts(), tab={id:111,generation:1};
 window.flush=()=>drafts.flush(tab);
 return <App><Java/><Console
 profile={{id:"local",name:"fixture",updateAt:1}} session="test" initialDatabase="fixture" console={{}}
 onPending={noop} onDraftChange={v=>drafts.update(tab,v)} onRetryDraft={noop} onDdl={noop}/></App>
}
createRoot(document.getElementById("root")).render(<Fixture/>);
`;
async function bundle(root,outDir){
 const id=join(root,"parser-fixture.tsx");
 const config=await loadConfigFromFile({command:"build",mode:"production"},join(root,"vite.config.ts"));
 const compression=config.config.plugins.find(p=>p.name==="compress-parsers");
 await build({root,configFile:false,logLevel:"error",esbuild:{jsx:"automatic"},
  worker:{format:"es"},plugins:[compression,{name:"test-entry", resolveId(path){if(path===id)return id},
    load(path){if(path===id)return entry}}],
  build:{outDir,copyPublicDir:false,assetsDir:"bundled",rolldownOptions:{input:id,output:{entryFileNames:"app.js"}}}});
}
function rss(pid,tree=false){
 const rows=execFileSync("ps",["-axo","pid=,ppid=,rss="],{encoding:"utf8"}).trim().split("\n").map(s=>s.trim().split(/\s+/).map(Number));
 const visit=id=>rows.filter(([p,parent])=>p===id||tree&&parent===id)
  .reduce((sum,[p,,mem])=>sum+(p===id?mem:visit(p)),0);
 return Math.round(visit(pid)/1024*10)/10;
}
async function run(version,mode,rtt,verify=false){
 const after=version==="after",remote=mode.endsWith("remote"),app=mode.startsWith("app");
 const dir=await mkdtemp(join(temp,"data-"));
 const {service,request,base}=await startStandalone(dir,{env:{...process.env,SUPER_TOOLBOX_TEST_BIN:after?newBinary:oldBinary}});
 await cp(join(temp,version,"bundled"),join(dir,"web/bundled"),{recursive:true});
 const metrics={version,mode,rtt,api:0,upload:0,download:0,assets:0,assetBytes:0};
 const files=[],errors=[],drafts=[];
 const server=createServer(async(req,res)=>{
  try{
   const path=new URL(req.url,"http://localhost").pathname;
   if(path==="/"){
    res.setHeader("content-type","text/html");
    return res.end('<!doctype html><meta charset="utf-8"><div id="root"></div><script type="module" src="/app.js"></script>');
   }
   if(path==="/favicon.ico"){res.writeHead(204);return res.end()}
   if(path==="/app.js"){
    res.setHeader("content-type","text/javascript");
    return res.end(await readFile(join(temp,version,path)));
   }
   if(path.startsWith("/bundled/")){
    if(remote&&!app)await sleep(rtt);
    const call=get(base+path,{headers:{"accept-encoding":req.headers["accept-encoding"]||"identity"}});
    const [reply]=await once(call,"response");
    metrics.assets++; metrics.assetBytes+=Number(reply.headers["content-length"]); files.push(path);
    if(path.endsWith(".wasm") && after) {
     assert.equal(reply.headers["content-encoding"],"gzip");
     assert.match(reply.headers["cache-control"],/immutable/);
    }
    res.writeHead(reply.statusCode,reply.headers);return reply.pipe(res);
   }
   res.setHeader("content-type","application/json");
   if(path.endsWith("/databases"))return res.end(JSON.stringify({code:200,success:true,message:"",result:{databases:["fixture"]}}));
   if(path.endsWith("/query-consoles/111")){
    const parts=[];for await(const part of req)parts.push(part);
    drafts.push(Buffer.concat(parts));
    if(remote)await sleep(rtt);
    return res.end('{"code":200,"message":"","success":true,"result":null}');
   }
   if(!path.startsWith("/codeConvert/")&&!path.endsWith("/query/diagnostics"))return res.end("[]");
   const chunks=[];for await(const chunk of req)chunks.push(chunk);
   const body=Buffer.concat(chunks);
   metrics.api++;metrics.upload+=body.length;
   if(remote)await sleep(rtt);
   const result=await request(base+path,{method:"POST",headers:{"content-type":"application/json","x-super-toolbox-database":"1"},body});
   const output=await result.text();
   metrics.download+=Buffer.byteLength(output);
   res.end(output);
  }catch(e){errors.push(String(e));res.writeHead(500);res.end()}
 });
 let chrome,browser;
 try{
  server.listen(0,"127.0.0.1");await once(server,"listening");
  chrome=await chromium.launchServer({channel:"chrome",headless:true,args:["--no-proxy-server","--host-resolver-rules=MAP toolbox.test 127.0.0.1"]});
  browser=await chromium.connect(chrome.wsEndpoint());
  const page=await browser.newPage();
  page.setDefaultTimeout(12000);
  page.on("pageerror",e=>errors.push(e.message));
  page.on("console",m=>{if(m.type()==="error")console.error(m.text().slice(0,180))});
  await page.addInitScript(({app,remote})=>{
   if(app){window.superToolboxDesktop=true;
    if(remote)localStorage.setItem("super-toolbox:service","00000000-0000-4000-8000-000000000001")}
   window.done=[];
   const Base=Worker;
   window.Worker=class extends Base{constructor(url,opts){super(url,opts);
    if(String(url).includes("mysql.worker"))this.addEventListener("message",({data})=>window.done.push(data.result));}};
  },{app,remote});
  await page.goto("http://"+(remote&&!app?"toolbox.test":"127.0.0.1")+":"+server.address().port+"/");
  const input=page.locator(".code-convert-textarea textarea,textarea.code-convert-textarea").first();
  const output=page.locator(".code-convert-textarea textarea,textarea.code-convert-textarea").last();
  await input.waitFor();
  const editor=page.locator(".cm-content").first(); await editor.waitFor();
  await sleep(450+rtt);
  metrics.browserStart=rss(chrome.process().pid,true);
  metrics.serverStart=rss(service.pid);
  const convert=async code=>{
   await input.fill(code);
   const start=performance.now();
   await page.locator(".code-convert-page .ant-btn-primary").click();
   await page.waitForFunction(([field,fragment])=>field.value.includes(fragment),[await output.elementHandle(),code.split(" ")[1]]);
   return Math.round(performance.now()-start);
  };
  const check=async text=>{
   await editor.focus(); await page.keyboard.press("ControlOrMeta+a");
   await page.evaluate(()=>window.done=[]);
   const start=performance.now();
   await page.keyboard.insertText(text);
   await page.waitForFunction(()=>window.done.length>0);
   return [Math.round(performance.now()-start),await page.evaluate(()=>window.done.at(-1))];
  };
  metrics.java=await convert(java);
  if(after)assert.match(await output.inputValue(),/costs: Record<string, number>/);
  let issues;
  [metrics.sql,issues]=await check(sql);
  assert.deepEqual(issues,[]);
  metrics.javaWarm=await convert(java.replace("Item","Product"));
  [metrics.sqlWarm,issues]=await check(sql+" AND id > 20");
  assert.deepEqual(issues,[]);
  await sleep(200);
  metrics.browserEnd=rss(chrome.process().pid,true);
  metrics.serverEnd=rss(service.pid);
  assert.equal(metrics.api,remote&&after?0:6);
  if(remote&&after){
   assert.equal(files.filter(x=>x.endsWith(".wasm")).length,2);
   assert(!files.some(x=>/javaToDts|mysqlQueryDiagnostics/.test(x)),files.join());
  }
  await page.evaluate(()=>window.flush());
  assert.equal(JSON.parse(drafts.at(-1)).sql,sql+" AND id > 20");
  const count=drafts.length;
  await editor.focus();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" AND qty > 4",{delay:15});
  await page.evaluate(()=>window.flush());
  const burst=drafts.slice(count);
  assert(JSON.parse(burst.at(-1)).sql.endsWith(" AND qty > 4"));
  metrics.burstDrafts=burst.length;
  metrics.burstBytes=burst.reduce((n,b)=>n+b.length,0);
  if(after&&remote&&verify)assert(burst.length<=2);
  await sleep(500+rtt);
  const outputMetrics={...metrics};
  if(mode==="web-remote"&&rtt===100){
   const pages=await Promise.all(Array.from({length:4},()=>browser.newPage()));
   await Promise.all(pages.map(async p=>{
    await p.addInitScript(()=>{ window.done=[]; const Base=Worker;
     window.Worker=class extends Base {constructor(url,opts){super(url,opts);
      if(String(url).includes("mysql.worker"))this.addEventListener("message",({data})=>window.done.push(data.result));}}; });
    await p.goto(page.url());await p.locator(".cm-content").first().waitFor();
   }));
   await sleep(650);
   const start=performance.now(), count=metrics.api;
   await Promise.all(pages.map(async p=>{
    await p.locator("textarea.code-convert-textarea").first().fill(java);
    await p.locator(".code-convert-page .ant-btn-primary").click();
    await p.locator(".cm-content").first().focus();
    await p.keyboard.insertText(sql);
    await p.waitForFunction(()=>window.done.length && [...document.querySelectorAll("textarea")].some(t=>t.value.includes("interface Item")));
    assert.deepEqual(await p.evaluate(()=>window.done.at(-1)),[]);
   }));
   outputMetrics.fourPagesMs=Math.round(performance.now()-start);
   outputMetrics.fourPagesApi=metrics.api-count;
   assert.equal(outputMetrics.fourPagesApi,after?0:8);
  }
  console.log(JSON.stringify(outputMetrics));
  if(verify&&remote&&after){
   await input.fill("");
   await page.locator("input[type=file]").setInputFiles(["First","Second"].map(name=>({
    name:name+".java",mimeType:"text/plain",buffer:Buffer.from("class "+name+" { List<Integer> numbers; }")
   })));
   await page.waitForFunction(el=>el.value.includes("Second"),await input.elementHandle());
   await page.locator(".code-convert-page .ant-btn-primary").click();
   await page.waitForFunction(el=>el.value.includes("Second"),await output.elementHandle());
   assert.match(await output.inputValue(),/interface First/);
   const [,bad]=await check("SELECT '😀'; SELECT a FROM");
   assert(bad.length>0 && bad[0].from>=12);
   await page.locator(".database-sql-diagnostic").first().waitFor();
   await input.fill("public class {");await page.locator(".code-convert-page .ant-btn-primary").click();
   await page.locator(".code-convert-page .ant-alert").waitFor();
   assert(files.some(x=>/javaToDts/.test(x)) && files.some(x=>/mysqlQueryDiagnostics/.test(x)));
   assert.equal(metrics.api,0);
   await convert("class Big { /*"+"x".repeat(512*1024)+"*/ List<Long> counts; }");
   const [,many]=await check(sql.concat(";").repeat(1000)+"SELECT");
   assert.equal(many.length,1);
   await page.evaluate(()=>window.flush());
   await page.reload();
   await input.waitFor();
   await convert(java);
   assert.deepEqual((await check(sql))[1],[]);
   assert.equal(files.filter(f=>f.endsWith(".wasm")).length,2,"WASM must survive a document reload in HTTP cache");
   assert.equal(metrics.api,0);
  }
  assert.deepEqual(errors,[]);
 }catch(e){console.error({metrics,files,errors});throw e}
 finally{
  await browser?.close();await chrome?.close();server.close();
  if(service.exitCode===null){const done=once(service,"exit");service.kill();await done}
 }
}
try{
 await bundle(current,join(temp,"after"));
 if(process.env.VERIFY){
  for(const mode of ["web-remote","app-remote","app-local","web-local"])await run("after",mode,20,true);
 }else{
  await bundle(resolve(oldRoot,"client"),join(temp,"before"));
  for(const rtt of [100,20,300]){
   for(const version of rtt===20?["after","before"]:["before","after"])await run(version,"web-remote",rtt);
  }
  for(const version of ["before","after"])await run(version,"app-local",0);
 }
}finally{await rm(temp,{recursive:true,force:true})}
