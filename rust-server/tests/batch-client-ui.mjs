// Run with the built Rust server and app-client/dist, using an isolated database.
// Chrome resolves both test hosts on loopback. The UI sees real, different HTTP origins.
import {strict as assert} from "node:assert";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {cp, mkdtemp, readFile, realpath, rm} from "node:fs/promises";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import sharp from "sharp";
import {startStandalone} from "./standalone.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const {BlobReader, Uint8ArrayWriter, ZipReader} = createRequire(new URL("../../client/package.json",import.meta.url))("@zip.js/zip.js");
const dir = await realpath(await mkdtemp(join(tmpdir(),"batch-web-")));
let app,browser,page;
const leaked = [], blocked = [], errors = [], downloads = [];
const source = createServer((req,res) => {
 if (req.headers["x-node-tools-account"] || req.headers.cookie || req.headers.referer) leaked.push(req.url);
 if (req.url !== "/cors") res.setHeader("Access-Control-Allow-Origin","*");
 if (req.url === "/slow") {res.write("waiting"); return;}
 if (req.url === "/missing") {res.writeHead(404); res.end(); return;}
 res.setHeader("Access-Control-Expose-Headers","Content-Disposition");
 res.setHeader("Content-Disposition","attachment; filename*=UTF-8''..%2Fdemo.txt");
 res.end("data " + req.url);
});
const contents = async blob => {
 const reader = new ZipReader(new BlobReader(blob), {useWebWorkers:false});
 try {
  const result = new Map();
  for (const entry of await reader.getEntries()) {
   assert.ok(!entry.directory && !result.has(entry.filename));
   result.set(entry.filename,Buffer.from(await entry.getData(new Uint8ArrayWriter(),{checkSignature:true})));
  }
  return result;
 } finally {await reader.close();}
};
try {
 const password = randomUUID(), login = {username:"member",password:randomUUID()};
 app = await startStandalone(dir,{password});
 const {base, request} = app;
 await cp("app-client/dist",join(dir,"web"),{recursive:true});
 const create = await (await request(base+"/accounts/change",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"create",...login})})).json();
 assert.equal(create.code,200,create.message);
 for (const path of ["/batchDownload/jobs","/imageTools/batches","/imageTools/colors/preview"]) {
  const denied = await (await request(base+path,{method:"POST",headers:{"x-forwarded-for":"192.0.2.18"}})).json();
  assert.equal(denied.code,403);
 }
 source.listen(0,"127.0.0.1");
 await once(source,"listening");
 const files = "http://files.test:"+source.address().port;
 const remote = base.replace("127.0.0.1","toolbox.test");
 browser = await chromium.launch({channel:"chrome",headless:true,args:["--no-proxy-server","--host-resolver-rules=MAP toolbox.test 127.0.0.1,MAP files.test 127.0.0.1"]});
 async function open(origin) {
  const p = await browser.newPage({viewport:{width:1400,height:920}});
  p.setDefaultTimeout(14000);
  p.on("pageerror",e=>errors.push(e.message));
  await p.goto(origin+"?server="+encodeURIComponent(origin));
  await p.locator("#username").fill(login.username);
  await p.locator("#password").fill(login.password);
  await p.locator("button[type=submit]").click();
  await p.getByRole("button",{name:"当前用户 member"}).waitFor();
  return p;
 }
 page = await open(remote);
 assert.equal(await page.evaluate(()=>isSecureContext),false);
 const remoteChecks = await page.evaluate(async credentials => {
  const auth = await (await fetch("/accounts/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(credentials)})).json();
  const headers = {"x-node-tools-account":auth.result.token};
  const codes = [];
  for (const path of ["/batchDownload/jobs/test","/imageTools/batches/test","/localFiles/fs/browse","/git/repos","/accounts/session"]) {
   codes.push((await (await fetch(path,{headers})).json()).code);
  }
  return codes;
 },login);
 assert.deepEqual(remoteChecks,[403,403,403,403,200]);
 page.on("request",req=>{
  const u = new URL(req.url());
  if (u.origin===remote && /^\/(batchDownload|imageTools|localFiles|appDownloads)\//.test(u.pathname)) blocked.push(u.pathname);
 });
 page.on("download",d=>downloads.push(d.suggestedFilename()));
 const menu = name=>page.getByRole("menuitem",{name}).click();
 for (const name of ["Git","MCP 设置","项目运行"]) assert.equal(await page.getByRole("menuitem",{name}).count(),0);
 await menu("字符串工具");
 await page.getByRole("tab",{name:"Base64 编解码"}).waitFor();
 assert.equal(await page.getByText("JSON 格式化").count(),0);
 await menu("JSON 编辑器");
 await page.locator(".json-editor-page").waitFor();
 await menu("批量下载");
 const input = page.locator("#batch-download-input");
 const start = page.getByRole("button",{name:"批量下载"});
 await input.waitFor();
 assert.equal(await page.locator("#batch-download-directory").count(),0);
 async function download(button) {
  const [d] = await Promise.all([page.waitForEvent("download"),button.click()]);
  const bytes = await readFile(await d.path());
  return d.suggestedFilename().endsWith(".zip") ? contents(new Blob([bytes])) : bytes;
 }
 await input.fill(["/one","/two","/cors","/missing"].map(s=>files+s).join("\n"));
 const batch = await download(start);
 assert.deepEqual([...batch.keys()].sort(),["demo (2).txt","demo.txt","失败记录.txt"]);
 assert.deepEqual([...batch].filter(([key])=>key.startsWith("demo")).map(([,v])=>v.toString()).sort(),["data /one","data /two"]);
 assert.match(batch.get("失败记录.txt").toString(),/CORS/);
 assert.match(batch.get("失败记录.txt").toString(),/HTTP 404/);
 await input.fill(files+"/single");
 assert.equal((await download(start)).toString(),"data /single");
 await input.fill(files+"/cors");
 await start.click();
 await page.getByText(/所有链接均下载失败/).waitFor();
 await input.fill(files+"/slow");
 await Promise.all([page.waitForRequest(files+"/slow"),start.click()]);
 await page.getByRole("button",{name:"取消下载"}).click();
 await page.getByText("任务已取消",{exact:true}).waitFor();
 assert.equal(downloads.length,2);
 console.log("PASS ordinary account, JSON tools, browser ZIP, CORS, HTTP 404, single, all failed, cancellation");
 await menu("图片处理");
 await page.getByText("批量处理",{exact:true}).click();
 const upload = page.locator(".image-batch-drop input[type=file]");
 await upload.waitFor({state:"attached"});
 assert.equal(await page.locator("#image-batch-output-directory").count(),0);
 const image = sharp({create:{width:16,height:8,channels:4,background:"#267ed1"}});
 await upload.setInputFiles([
  {name:"photo.png",mimeType:"image/png",buffer:await image.clone().png().toBuffer()},
  {name:"photo.tif",mimeType:"image/tiff",buffer:await image.clone().tiff().toBuffer()},
  {name:"broken.png",mimeType:"image/png",buffer:Buffer.from("invalid")}
 ]);
 const choose = async (label,name)=>{
  await page.getByLabel(label,{exact:true}).click();
  await page.locator(".ant-select-dropdown:visible").getByText(name,{exact:true}).click();
 };
 await choose("批量处理功能","统一尺寸");
 await choose("批量尺寸方式","固定宽度");
 await page.getByLabel("批量目标宽度",{exact:true}).fill("8");
 await page.keyboard.press("Tab");
 const resized = await download(page.getByRole("button",{name:"开始统一尺寸"}));
 assert.deepEqual([...resized.keys()].sort(),["photo (2).png","photo.png","失败记录.txt"]);
 for (const [key,data] of resized) {
  if (key.endsWith(".txt")) {assert.match(data.toString(),/broken.png/); continue;}
  const meta = await sharp(data).metadata();
  assert.deepEqual([meta.width,meta.height,meta.format],[8,4,"png"]);
 }
 await choose("批量处理功能","颜色替换");
 await page.getByLabel("替换前预览",{exact:true}).first().waitFor();
 await page.getByRole("button",{name:"提取图片颜色"}).click();
 await page.locator(".image-batch-panel .image-color-rule .ant-color-picker-trigger").last().click();
 const hex = page.locator(".ant-color-picker-hex-input input:visible").last();
 await hex.fill("ff3300");
 await hex.press("Enter");
 await page.keyboard.press("Escape");
 const colors = await download(page.getByRole("button",{name:"开始批量替色"}));
 const pixels = await sharp(colors.get("photo.png")).removeAlpha().raw().toBuffer();
 assert.deepEqual([...pixels.slice(0,3)],[255,51,0]);
 await choose("批量处理功能","裁切图片");
 await choose("批量裁切方式","自由裁切");
 await page.getByLabel("批量裁切宽度",{exact:true}).fill("7");
 await page.getByLabel("批量裁切高度",{exact:true}).fill("5");
 await page.keyboard.press("Tab");
 const crop = await download(page.getByRole("button",{name:"开始批量裁切"}));
 const meta = await sharp(crop.get("photo.png")).metadata();
 assert.deepEqual([meta.width,meta.height],[7,5]);
 assert.deepEqual(leaked,[]);
 assert.deepEqual(blocked,[]);
 assert.equal(downloads.length,5);
 console.log("PASS PNG + TIFF/WASM, resize, crop, bad image, color preview and replacement, no batch API or credential leakage");
 await page.close();
 page = await open(base);
 await menu("批量下载");
 await page.locator("#batch-download-directory").fill(dir);
 await page.locator("#batch-download-input").fill(files.replace("files.test","127.0.0.1")+"/local");
 await page.getByRole("button",{name:"批量下载"}).click();
 await page.getByText("下载完成",{exact:true}).waitFor();
 assert.equal(await readFile(join(dir,"demo.txt"),"utf8"),"data /local");
 await menu("图片处理");
 await page.getByText("批量处理",{exact:true}).click();
 await page.locator("#image-batch-output-directory").waitFor();
 assert.deepEqual(errors,[]);
 console.log("PASS loopback Web member directory output");
} catch(error) {
 console.error({blocked,errors,downloads},await page?.locator("body").innerText().then(v=>v.slice(-800)).catch(()=>""));
 throw error;
} finally {
 await browser?.close();
 source.closeAllConnections();
 source.close();
 if (app && app.service.exitCode===null) {const done=once(app.service,"exit"); app.service.kill(); await done;}
 await rm(dir,{recursive:true,force:true});
}
