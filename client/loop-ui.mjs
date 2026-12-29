// NODE_PATH must include Playwright. The real modal runs in Chrome with synthetic REST responses.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {readFile} from "node:fs/promises";
import {build,stop} from "esbuild";

const {chromium}=createRequire(import.meta.url)("playwright");
const baseline=process.env.LOOP_BASE_CLIENT;
const bundle=await build({
 stdin:{resolveDir:baseline||fileURLToPath(new URL(".",import.meta.url)),loader:"tsx",contents:`
  import {useState} from "react";
  import {createRoot} from "react-dom/client";
  import {MemoryRouter} from "react-router-dom";
  import {KeepAliveActiveContext} from "./src/layout/keepAliveActive.ts";
  import {LoopExecutionModal} from "./src/components/httpClient/LoopExecutionModal.tsx";
  const source=window.loopSource??{id:"req",name:"test",method:"GET",url:"https://example.invalid",path:[],query:[],headers:[],
   bodyMode:"none",bodyText:"",formItems:[],authMode:"none",auth:{},preOps:[],postOps:[],assertions:[]};
  function Test(){
   const [open,setOpen]=useState(false),[active,setActive]=useState(true),[running,setRunning]=useState(false);
   return <KeepAliveActiveContext.Provider value={active}>
    <button id="loop" onClick={()=>setOpen(true)}>{running?"循环执行中":"循环执行"}</button>
    <button id="switch" onClick={()=>setActive(v=>!v)}>切换工具</button>
    <LoopExecutionModal open={open} source={source} environments={[]} environmentId={null}
     beforeStart={async()=>{}} onClose={()=>setOpen(false)} onRunningChange={setRunning}/>
   </KeepAliveActiveContext.Provider>;
  }
  createRoot(document.getElementById("root")).render(<MemoryRouter><Test/></MemoryRouter>);
 `},
 bundle:true,write:false,jsx:"automatic",format:"esm",outdir:"out",define:{"process.env.NODE_ENV":'"production"'}
});
await stop();
const browser=await chromium.launch({channel:"chrome",headless:true});
console.log(browser.version(),baseline?"baseline":"current");
try {
 if(process.env.LOOP_LIVE_BIN){
  const {live}=await import("./loop-live.mjs");
  for(const mode of ["app","web"])await live(browser,bundle,mode);
 }else await Promise.all(["app","app-remote","web","web-remote"].map(replay));
} finally {await browser.close();}

async function replay(mode){
 const app=mode.startsWith("app"),service="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
 const page=await browser.newPage({viewport:{width:1440,height:1050}});
 page.setDefaultTimeout(7000);
 const errors=[],calls=[];
 let iterations=[2],running=true,saved;
 page.on("pageerror",err=>{errors.push(err.message);console.error(err.message);});
 const summary=iteration=>({iteration,state:"finished",startedAt:1,durationMs:10,status:200,assertionStatus:"none",
  variables:{preview:"x".repeat(4096)},error:null,truncated:false});
 await page.route("**/*",async route=>{
  const req=route.request(),url=new URL(req.url()),path=url.pathname;
  if(path==="/")return route.fulfill({contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><div id="root"></div>'});
  if(path==="/appDownloads/save"){
   saved=req.postDataBuffer().toString().split("\r\n\r\n")[1].split("\r\n--")[0];
   return route.fulfill({json:{id:1,name:"out.json"}});
  }
  const reply=result=>{
   const body=JSON.stringify(result);
   calls.push({path,bytes:Buffer.byteLength(body),service:req.headers()["x-super-toolbox-service"]});
   return route.fulfill({contentType:"application/json",body});
  };
  if(path.endsWith("/config"))return reply(null);
  if(path.endsWith("/limits"))return reply({maxConcurrency:4});
  if(path.endsWith("/current")||path.endsWith("/runs/r"))return reply({id:"r",requestId:"req",state:running?"running":"finished",
   resultCount:iterations.length,completed:iterations.length,succeeded:iterations.length,failed:0,total:3,rows:[]});
  if(path.endsWith("/results")){
   if(app&&url.searchParams.has("iterations"))return reply({runId:"r",total:iterations.length,gaps:[{first:1,last:1}]});
   const p=Number(url.searchParams.get("page")),n=Number(url.searchParams.get("pageSize"));
   return reply({runId:"r",total:iterations.length,page:p,pageSize:n,rows:iterations.slice((p-1)*n,p*n).map(summary)});
  }
  if(path.includes("/results/")){
   const i=Number(path.split("/").at(-1));
   if(!iterations.includes(i))return reply({success:false,code:404,message:"尚未完成"});
   if(app&&url.searchParams.has("bodyOnly"))return reply({iteration:i,state:"finished",truncated:false,partialResponse:{body:JSON.stringify({id:i})}});
   return reply({...summary(i),postVariables:{},response:{body:JSON.stringify({id:i}),status:200}});
  }
  errors.push(path);return route.abort();
 });
 if(app)await page.addInitScript(()=>{window.superToolboxDesktop=true;});
 await page.goto((mode==="web-remote"?"https://tools.invalid":"http://127.0.0.1")+"/"+(mode==="app-remote"?"?service="+service:""));
 for(const file of bundle.outputFiles){
  if(file.path.endsWith(".css"))await page.addStyleTag({content:file.text});
  else await page.addScriptTag({type:"module",content:file.text});
 }
 const button=name=>page.getByRole("button",{name,exact:true});
 const table=page.locator(".http-loop-results");
 await page.waitForFunction(()=>document.querySelector("#loop")?.textContent==="循环执行中");
 await page.locator("#loop").click();
 await table.locator('tr[data-row-key="2"]').waitFor();
 await page.waitForTimeout(2200);
 const visible=calls.splice(0);
 await button("收起弹窗").click();
 await page.waitForTimeout(3350);
 const collapsed=calls.splice(0);
 await page.locator("#switch").click();
 iterations=[2,3];await page.waitForTimeout(3250);
 const hidden=calls.splice(0);
 const stats=list=>({reads:list.length,pages:list.filter(x=>x.path.endsWith("/results")).length,bytes:list.reduce((n,x)=>n+x.bytes,0)});
 console.log(mode,JSON.stringify({visible:stats(visible),collapsed:stats(collapsed),hidden:stats(hidden)}));
 for(const call of [...visible,...collapsed,...hidden])assert.equal(call.service,mode==="app-remote"?service:undefined);
 if(!baseline){
  assert.equal(stats(visible).pages,1);assert.equal(stats(collapsed).pages,0);assert.equal(hidden.length,0);
 }
 await page.locator("#switch").click();
 await page.locator("#loop").click();
 await table.locator('tr[data-row-key="3"]').waitFor();
 await button("导出结果").click();
 await page.getByText("JSON",{exact:true}).click();
 const download=!app&&!baseline?page.waitForEvent("download"):null;
 await button("导出 .json").click();
 if(baseline){
  await page.getByText(/第 1 轮读取失败/).waitFor();
 }else{
  if(download)saved=await readFile(await (await download).path(),"utf8");
  else await page.getByText(/JSON 已保存/).waitFor();
  assert.deepEqual(JSON.parse(saved),[{id:2},{id:3}]);
  iterations=[1,2,3];running=false;
  await table.locator('tr[data-row-key="1"]').waitFor();
  await table.getByText("已完成",{exact:true}).waitFor();
  await table.locator('tr[data-row-key="2"] button').click();
  const summary=page.getByText("发送前变量快照");
  await summary.waitFor();
  const snapshot=page.locator(".http-loop-detail details pre");
  assert.equal(await snapshot.count(),0);
  await summary.click();
  assert.equal(JSON.parse(await snapshot.textContent()).preview.length,4096);
  assert.equal(await page.locator("#loop").textContent(),"循环执行");
 }
 assert.deepEqual(errors,[]);
 await page.close();
}
