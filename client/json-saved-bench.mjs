// Run from project root after packaging, with playwright-core available.
import {createRequire} from "node:module";
import {mkdtemp,cp,rm} from "node:fs/promises";
import {join,resolve} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {startStandalone} from "../rust-server/tests/standalone.mjs";
const {chromium}=createRequire(import.meta.url)("playwright-core");
// Opt in explicitly to a read-only source and select exactly one stored file.
const {SOURCE_DB,SOURCE_BYTES}=process.env;
assert(SOURCE_DB && Number.isSafeInteger(Number(SOURCE_BYTES)));
const dir=await mkdtemp(resolve("rust-server/target/pipeline-ui-"));
const password=randomUUID();
const packaged=resolve(process.env.TEST_PACKAGE || "rust-server/target/package");
const {service,base,request}=await startStandalone(dir,{password,env:{...process.env,SUPER_TOOLBOX_TEST_BIN:join(packaged,"super-toolbox-server")}});

let browser,page;
try {
	const db=new DatabaseSync(SOURCE_DB,{readOnly:true});
	db.exec("PRAGMA query_only=ON; BEGIN");
	const rows=db.prepare("SELECT id,prefs,large FROM json_edit WHERE json_extract(large,'$.bytes')=?").all(Number(SOURCE_BYTES));
	assert.equal(rows.length,1);
	const [{id,prefs,large}]=rows;
	const {pipeline}=JSON.parse(prefs),{parts,bytes}=JSON.parse(large);
	assert(pipeline.transform && pipeline.sort && pipeline.filter);
	const key=randomUUID(),url=base+"/jsonEditor/large/"+key;
	async function send(path,method,data){
		const r=await (await request(path,{method,headers:{"content-type":"application/json"},body:JSON.stringify(data)})).json();
		assert.equal(r.code,200);
	}
	const read=db.prepare("SELECT content FROM json_edit_chunk WHERE file_id=? AND part=?");
	for(let i=0;i<parts;i++)await send(url+"/chunks/"+i,"PUT",{text:read.get(id,i).content});
	db.close();
	await send(url+"/finish","POST",{name:"sample.json",parts,bytes,array:true,object:false});
	await send(base+"/jsonEditor/files/"+key+"/preferences","PUT",{prefs:{pipeline}});
	console.log("isolated copy",bytes,parts);
	await cp(process.env.TEST_DIST || join(packaged,"web"),join(dir,"web"),{recursive:true});

	const origin=base;
	browser=await chromium.launch({channel:"chrome",headless:true,args:["--no-proxy-server"]});
	page=await browser.newPage({viewport:{width:1440,height:900}});
	page.setDefaultTimeout(18000);
	const calls=[];
	page.on("request",r=>{if(r.url().includes("/jsonEditor/")) calls.push(new URL(r.url()).pathname);});

	await page.addInitScript(force=>{
		const original=window.fetch;
		window.fetch=function(input,opts){
			if(force && (input.url??String(input)).endsWith("/preview"))return Promise.resolve(Response.json({success:true,code:200,message:"success",result:{fallback:true}}));
			if((input.url??String(input)).endsWith("/jsonEditor/compute/index"))window.savedResult=input instanceof Request?input.clone().blob():Promise.resolve(opts.body);
			return original.call(this,input,opts);
		};
	},!!process.env.TEST_WASM);
	await page.goto(origin+"/json-editor");
	await page.locator("#username").fill("root");
	if(await page.locator("#server").isVisible()) await page.locator("#server").fill(origin);
	await page.locator('input[type="password"]').fill(password);
	await page.locator('button[type="submit"]').click();
	await page.getByText("JSON 编辑器",{exact:true}).first().click();
	const panel=page.locator(".json-editor-file-panel");
	await panel.waitFor();

	await panel.getByText("sample.json",{exact:true}).first().click();
	await page.locator(".continuous-json .cm-content").first().waitFor();
	await page.locator('button[title="脚本转换与过滤"]:visible').first().click();
	const dialog=page.locator(".ant-modal:visible");
	const start=performance.now();
	await dialog.getByText("运行预览",{exact:true}).click();
	await dialog.getByText("样本 100 条").waitFor();
	console.log("preview ms",Math.round(performance.now()-start));
	// Exclude Playwright actionability waits and locator polling from the UI timer.
	await dialog.evaluate(modal=>{
		const observer=new MutationObserver(()=>{
			if(!modal.isConnected || modal.offsetHeight===0) {
				performance.mark("pipeline-hidden");
				observer.disconnect();
			}
		});
		observer.observe(document.body,{attributes:true,subtree:true,childList:true});
		document.addEventListener("click",()=>performance.mark("pipeline-click"),{once:true,capture:true});
	});
	await dialog.getByText("应用到新文档",{exact:true}).click();
	await Promise.race([
		dialog.waitFor({state:"hidden",timeout:300000}),
		dialog.locator(".ant-alert-error").waitFor({timeout:300000}).then(async()=>{
			throw Error("Pipeline failed after "+calls.length+" requests");
		})
	]);
	await page.locator(".continuous-json .cm-content").first().waitFor();
	console.log("click to dialog close ms",await page.evaluate(()=>Math.round(
		performance.measure("pipeline-total","pipeline-click","pipeline-hidden").duration
	)));
	console.log("chunk requests",calls.filter(x=>x.includes("/chunks/")).length);
	const result=await page.evaluate(async()=>{
		const b=await window.savedResult;
		if(!b)throw Error("missing blob");
		const buf=await b.arrayBuffer();
		return [buf.byteLength,Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",buf)),x=>x.toString(16).padStart(2,"0")).join("")];
	});
	console.log(result);
	if(process.env.EXPECT_HASH)assert.equal(result[1],process.env.EXPECT_HASH);
} finally {
	// Keep the isolated data cleanup independent of Chrome shutdown.
	service.kill();
	try {
		await rm(dir,{recursive:true,force:true,maxRetries:3});
	} finally {
		await browser?.close();
	}
}
