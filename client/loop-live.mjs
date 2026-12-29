// LOOP_LIVE_BIN=/absolute/server node client/loop-ui.mjs
// Exercise both client code paths against an isolated Rust account. The local
// same-origin relay injects its temporary credential only for loop API calls.
import assert from "node:assert/strict";
import {once} from "node:events";
import {mkdtemp,rm} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startStandalone} from "../rust-server/tests/standalone.mjs";

function meter(server){
 const sockets=new Set();
 server.on("connection",socket=>sockets.add(socket));
 return ()=>[...sockets].reduce((n,s)=>n+s.bytesRead+s.bytesWritten,0);
}
async function listen(server){
 server.listen(0,"127.0.0.1");
 await once(server,"listening");
 return "http://127.0.0.1:"+server.address().port;
}
export async function live(browser,bundle,mode){
 const dir=await mkdtemp(join(tmpdir(),"loop-ui-"));
 const page=await browser.newPage({viewport:{width:1480,height:1000}});
 page.setDefaultTimeout(18000);
 const calls=[],errors=[],received=[];
 let server,active=0,peak=0;
 const target=createServer(async(req,res)=>{
  peak=Math.max(++active,peak);
  let body="";
  for await(const chunk of req)body+=chunk;
  received.push(body);
  setTimeout(()=>{active--;res.end("x".repeat(1024));},360);
 });
 const relay=createServer(async(req,res)=>{
  if(req.url==="/"){
   res.setHeader("content-type","text/html");
   return res.end('<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><div id="root"></div>');
  }
  if(!req.url.startsWith("/httpClient/loop/")||req.method!=="GET"){res.writeHead(404);return res.end();}
  try{
   calls.push(req.url);
   const r=await server.request(server.base+req.url);
   const bytes=Buffer.from(await r.arrayBuffer());
   res.writeHead(r.status,{"content-type":"application/json","content-length":bytes.length});
   res.end(bytes);
  }catch(e){errors.push(e.message);res.destroy();}
 });
 const wire=meter(relay),outbound=meter(target);
 try{
  const url=await listen(target),origin=await listen(relay);
  server=await startStandalone(dir,{env:{...process.env,SUPER_TOOLBOX_TEST_BIN:process.env.LOOP_LIVE_BIN}});
  async function api(path,body){
   const r=await server.request(server.base+"/httpClient/"+path,{method:body?"POST":"GET",
    headers:{"content-type":"application/json"},body:JSON.stringify(body)});
   const p=await r.json();
   assert.equal(p.code,200,p.message);
   return p.result;
  }
  const {id:collectionId}=await api("collections",{name:"test"});
  const scripts=process.env.LOOP_LIVE_SCRIPT==="1"?{
   preScript:'pm.request.body.raw+=":script"',
   postScript:'pm.test("response",()=>{if(pm.response.code!==200||pm.response.text().length!==1024)throw Error("bad response")})'
  }:{};
  const source=await api("requests",{name:"sample",method:"POST",url,collectionId,...scripts});
  const list=Array.from({length:100},(_,i)=>"item-"+i);
  const config={requestId:source.id,caseId:null,environmentId:null,
   variables:[{name:"list",valueType:"json",value:JSON.stringify(list)}],
   indexRules:[{name:"i",arrayPath:"list",mode:"increment"}],
   execution:{mode:"count",count:list.length,concurrency:4,intervalMs:0,onError:"stop",stopCondition:{join:"and",items:[]}},
   requestParams:{path:[],query:[],headers:[],bodyMode:"raw",bodyText:"{{list[i]}}",formItems:[],authMode:"none",auth:{}}};
  page.on("pageerror",e=>errors.push(e.message));
  await page.route("**/*",r=>new URL(r.request().url()).origin===origin?r.continue():r.abort());
  await page.goto(origin);
  await page.evaluate(({source,mode})=>{window.loopSource=source;if(mode==="app")window.superToolboxDesktop=true;},{source,mode});
  const baseBytes=wire();
  const cdp=await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const metric=async()=>Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(x=>[x.name,x.value]));
  const initial=await metric();
  let heap=0;
  const timer=setInterval(()=>metric().then(m=>{heap=Math.max(heap,m.JSHeapUsedSize);}).catch(()=>{}),100);
  try{
   const {id}=await api("loop/start",{config});
   for(const f of bundle.outputFiles){
    if(f.path.endsWith(".css"))await page.addStyleTag({content:f.text});
    else await page.addScriptTag({type:"module",content:f.text});
   }
   await page.waitForFunction(()=>document.querySelector("#loop")?.textContent==="循环执行中");
   await page.locator("#loop").click();
   await page.locator('.http-loop-results tr[data-row-key="1"]').waitFor();
   await page.waitForTimeout(1450);
   await page.getByRole("button",{name:"收起弹窗",exact:true}).click();
   await page.waitForTimeout(3100);
   await page.locator("#switch").click();
   await page.waitForTimeout(2450);
   await page.locator("#switch").click();
   await page.locator("#loop").click();
   await page.getByText("已完成",{exact:true}).first().waitFor();
   const status=await api("loop/runs/"+id);
   assert.equal(status.succeeded,100);
   assert.deepEqual(received.sort(),list.map(v=>scripts.preScript?v+":script":v).sort());
   assert.equal(peak,4);
   assert.deepEqual(errors,[]);
   const end=await metric();
   console.log(JSON.stringify({mode,reads:calls.length,bytes:wire()-baseBytes,requests:received.length,
    targetBytes:outbound(),peak,ms:status.finishedAt-status.startedAt,
    rendererTaskMs:Math.round(1000*(end.TaskDuration-initial.TaskDuration)),heapMiB:+(heap/1048576).toFixed(1)}));
  }finally{clearInterval(timer);}
 }finally{
  await page.close();
  for(const s of [relay,target]){s.close();s.closeAllConnections();}
  if(server&&server.service.exitCode===null){const done=once(server.service,"exit");server.service.kill();await done;}
  await rm(dir,{recursive:true,force:true,maxRetries:5});
 }
}
