// From project root: SOURCE_DB=... SUPER_TOOLBOX_WASI_DIR=... node client/json-catch-bench.mjs
// Optional CASES=name1,name2 and MIXED=1. DISK_PROFILE=1 uses a fresh non-incognito browser profile. Only the disposable instance receives writes.
// For the compact order export, set SOURCE_JSON to its read-only path, GUARD_ROWS=20000 or 500000,
// and CASES=javascript-guard,typescript-guard,python-guard,ruby-guard,php-guard,lua-guard.
// Timing starts at the last confirmation click, including execution, creation and opening.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {cp,mkdtemp,rm} from "node:fs/promises";
import {createRequire} from "node:module";
import {join,resolve} from "node:path";
import {openAsBlob} from "node:fs";
import {DatabaseSync} from "node:sqlite";
import {buildSync} from "esbuild";
import {startStandalone} from "../rust-server/tests/standalone.mjs";
import {cases,stringifyCases,dateCase,dialectCases,divisionCases,editCases,guardCases} from "./json-catch-cases.mjs";

const {chromium}=createRequire(import.meta.url)("playwright-core");
const {SOURCE_DB,CASES,MIXED,SUPER_TOOLBOX_WASI_DIR}=process.env;
assert(SOURCE_DB||process.env.SOURCE_JSON,"Set SOURCE_DB or SOURCE_JSON");
const guardRows=Number(process.env.GUARD_ROWS || 20000);
assert(Number.isInteger(guardRows) && guardRows>=20000 && guardRows<=500000,"GUARD_ROWS must be an integer between 20000 and 500000");
const selected=CASES ? CASES.split(",").map(name=>[...cases,...stringifyCases,dateCase,...dialectCases,...divisionCases,...editCases,...guardCases(guardRows)].find(c=>c.name===name)) : cases;
assert(selected.length && selected.every(Boolean),"Unknown or empty case selection");
const packaged=resolve(process.env.TEST_PACKAGE || "rust-server/target/package");
const password=randomUUID(), key=randomUUID(), mixed=MIXED==="1";
const sourceBytes=444150242;
const runtimeFiles={python:"python-3.11.3.wasm",ruby:"ruby-3.2.0.wasm",php:"php-cgi-8.2.0.wasm"};
const log=value=>console.log(JSON.stringify(value));
const hashScript=buildSync({stdin:{
	contents:'import {sha256} from "@noble/hashes/sha2.js";globalThis.rowDigest=sha256;globalThis.resultHash=sha256.create();globalThis.rowsHash=sha256.create()',
	resolveDir:resolve("client")
},write:false,bundle:true,platform:"browser"}).outputFiles[0].text;

// Alternative for the original compact export, without importing it into a user database.
async function seedExport(send,url,path) {
	assert(!mixed);
	const file=await openAsBlob(path);
	const decoder=new TextDecoder("utf8",{fatal:true});
	let pending="",parts=0,total=0,bytes=1;
	const chunk=async text=>{
		const members=JSON.parse("["+text+"]");
		assert.equal(members.length,1000);
		await send(url+"/chunks/"+parts++,"PUT",{text});
		total+=members.length;
		bytes+=Buffer.byteLength(text)+1;
	};
	for await(const data of file.slice(1,-1).stream()) {
		pending+=decoder.decode(data,{stream:true});
		while(pending.length>=500000) {
			// The export has the same leading id key on each order.
			let at=-1;
			for(let i=0;i<1000;i++){
				at=pending.indexOf('},{"id":"',at+1);
				if(at<0)break;
			}
			if(at<0)break;
			await chunk(pending.slice(0,at+1));
			pending=pending.slice(at+2);
		}
	}
	await chunk(pending+decoder.decode());
	assert.equal(total,500000);
	assert.equal(bytes,file.size);
	await send(url+"/finish","POST",{name:"sample.json",parts,bytes,array:true,object:false});
	log({type:"seed",export:true,total,bytes,parts});
}

async function seed(send,url) {
	if(process.env.SOURCE_JSON)return seedExport(send,url,process.env.SOURCE_JSON);
	const db=new DatabaseSync(SOURCE_DB,{readOnly:true});
	let total=0,changed=0,matchedChanges=0,matched=0,measured=1;
	try {
		db.exec("PRAGMA query_only=ON; BEGIN");
		const rows=db.prepare("SELECT id,large FROM json_edit WHERE json_extract(large,'$.bytes')=?").all(sourceBytes);
		assert.equal(rows.length,1);
		const [{id,large}]=rows;
		const {parts,bytes,array}=JSON.parse(large);
		assert.equal(array,true);
		const read=db.prepare("SELECT content FROM json_edit_chunk WHERE file_id=? AND part=?");
		for(let i=0;i<parts;i++) {
			const {content}=read.get(id,i);
			const members=JSON.parse("["+content+"]");
			let ordinal=0;
			const text=content.replace(/"properties"\s*:\s*"([\[{])/g,(prefix,first)=>{
				const row=members[ordinal++];
				assert(row && row.properties[0]===first,"Unexpected properties layout");
				if(row.quantity===1) matched++;
				if(!mixed || (total+ordinal-1)%10) return prefix;
				changed++;
				if(row.quantity===1) matchedChanges++;
				return prefix.slice(0,-1)+"!";
			});
			assert.equal(ordinal,members.length);
			total+=ordinal;
			measured+=Buffer.byteLength(text)+1;
			await send(url+"/chunks/"+i,"PUT",{text});
		}
		assert.equal(measured,bytes);
		await send(url+"/finish","POST",{name:"sample.json",parts,bytes,array:true,object:false});
		log({type:"seed",mixed,total,matched,changed,matchedChanges,bytes,parts});
	} finally {
		db.close();
	}
}

// ps RSS is in KiB. Shared pages can appear in more than one Chrome process.
// The combined peak is sampled simultaneously, not the sum of separate peaks.
function sample(root,service) {
	const rows=execFileSync("ps",["-axo","pid=,ppid=,rss="],{encoding:"utf8",maxBuffer:4<<20}).trim()
		.split("\n").map(line=>line.trim().split(/\s+/).map(Number));
	const rss=new Map(),children=new Map();
	for(const [pid,ppid,size] of rows) {
		rss.set(pid,size);
		if(!children.has(ppid)) children.set(ppid,[]);
		children.get(ppid).push(pid);
	}
	const stack=[root];
	let chrome=0;
	while(stack.length) {
		const id=stack.pop();
		chrome+=rss.get(id) || 0;
		stack.push(...(children.get(id) || []));
	}
	const server=rss.get(service);
	assert(chrome && server,"Missing browser or server RSS");
	return {at:Date.now(),chrome,server,combined:chrome+server};
}

function summary(points,start,end) {
	const base=points.filter(p=>p.at<=start).at(-1) || points[0];
	const running=points.filter(p=>p.at>=start && p.at<=end);
	assert(running.length,"No memory samples during execution");
	const peak=Object.fromEntries(["chrome","server","combined"].map(k=>[k,Math.max(base[k],...running.map(p=>p[k]))]));
	return {samples:running.length,...Object.fromEntries(["chrome","server","combined"].map(k=>[k,{
		baseKiB:base[k],peakKiB:peak[k],increaseKiB:peak[k]-base[k]
	}]))};
}

async function cacheRuntime(page,lang) {
	const file=runtimeFiles[lang];
	if(!file) return;
	await page.evaluate(async({lang,file})=>{
		const response=await fetch("/"+file);
		if(!response.ok) throw Error("Runtime unavailable");
		const bytes=await response.arrayBuffer();
		const hash=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),b=>b.toString(16).padStart(2,"0")).join("");
		// The application verifies the pinned hash before running the interpreter.
		await new Promise((ok,fail)=>{
			const open=indexedDB.open("toolbox-json-runtimes",1);
			open.onupgradeneeded=()=>open.result.createObjectStore("packages");
			open.onerror=()=>fail(open.error);
			open.onsuccess=()=>{
				const tx=open.result.transaction("packages","readwrite");
				tx.objectStore("packages").put({bytes,hash},lang);
				tx.oncomplete=()=>{open.result.close();ok();};
				tx.onabort=()=>fail(tx.error);
			};
		});
	},{lang,file});
}

async function runCase({name,...pipeline},instance,send) {
	const {base,service}=instance;
	const {lang}=pipeline;
	await send(base+"/jsonEditor/files/"+key+"/preferences","PUT",{prefs:{pipeline}});
	// Force the original QuickJS engine when checking a baseline that already has an IR plan.
	if(process.env.ORIGINAL_JS==="1" && ["javascript","typescript"].includes(lang)){
		const reference={...pipeline,filter:"void 0; "+pipeline.filter,sort:"void 0; "+pipeline.sort,transform:"void 0; "+pipeline.transform};
		await send(base+"/jsonEditor/files/"+key+"/preferences","PUT",{prefs:{pipeline:reference}});
	}
	const options={channel:"chrome",headless:true,args:["--no-proxy-server"]};
	const viewport={width:1440,height:900};
	// Incognito OPFS can use RAM. Measure that mode separately from a
	// normal disk-backed profile. Never attach to an existing browser.
	const diskProfile=process.env.DISK_PROFILE==="1";
	const chrome=diskProfile ? undefined : await chromium.launchServer(options);
	const context=diskProfile ? await chromium.launchPersistentContext("",{...options,viewport}) : undefined;
	try {
		const browser=context ? context.browser() : await chromium.connect(chrome.wsEndpoint());
		const page=context ? context.pages()[0] : await browser.newPage({viewport});
		let pid=chrome?.process().pid;
		if(context){
			const session=await browser.newBrowserCDPSession();
			const {processInfo}=await session.send("SystemInfo.getProcessInfo");
			pid=processInfo.find(p=>p.type==="browser").id;
			await session.detach();
		}
		page.setDefaultTimeout(30000);
		await page.goto(base+"/json-editor");
		await cacheRuntime(page,lang);
		await page.locator("#username").fill("root");
		if(await page.locator("#server").isVisible()) await page.locator("#server").fill(base);
		await page.locator('input[type="password"]').fill(password);
		await page.locator('button[type="submit"]').click();
		await page.getByText("JSON 编辑器",{exact:true}).first().click();
		const panel=page.locator(".json-editor-file-panel");
		await panel.getByText("sample.json",{exact:true}).first().click();
		await page.locator(".continuous-json .cm-content").first().waitFor();
		await page.locator('button[title="脚本转换与过滤"]:visible').first().click();
		const guard=name.endsWith("-guard");
		if(guard) {
			page.on("pageerror",e=>log({type:"pageError",name,message:e.message.slice(0,200)}));
			page.on("crash",()=>log({type:"crash",name}));
		}
		const modal=page.locator(".ant-modal:visible");
		const dialog=guard ? modal.filter({hasText:"过滤、排序、转换"}) : modal;
		if(runtimeFiles[lang]) await dialog.getByText(/已缓存/).waitFor();
		await dialog.getByText("运行预览",{exact:true}).click();
		await dialog.getByText("样本 100 条").waitFor();
		const create=dialog.getByText("应用到新文档",{exact:true});
		await create.click({trial:true});
		let startButton=create;
		if(guard){
			const hasFallback=await dialog.getByText(/样本回退至原语言/).count();
			await dialog.getByText("AST 执行诊断",{exact:true}).click();
			const pop=page.locator(".ant-popover:visible");
			await pop.getByText("样本实际检测").waitFor();
			const diagnosis=await pop.innerText();
			log({type:"sample",name,diagnosis});
			await dialog.getByText("AST 执行诊断",{exact:true}).click();
			await pop.waitFor({state:"hidden"});
			if(hasFallback || diagnosis.includes(" · 原语言 · ") || diagnosis.includes("未加速")){
				await create.click();
				startButton=page.getByText("仍然执行",{exact:true});
				await startButton.waitFor();
			}
		}
		await dialog.evaluate(modal=>{
			// Keep only the result reference, including a direct OPFS-backed File.
			const handles=window.FileSystemFileHandle?.prototype;
			const getFile=handles?.getFile;
			if(getFile) handles.getFile=async function(){
				const file=await getFile.call(this);
				if(file.size>10*1024*1024) {
					window.fileReady=performance.timeOrigin+performance.now();
					window.benchResult=file;
				}
				return file;
			};
			const NativeBlob=window.Blob;
			// Fallback pipelines create their OPFS File in the worker realm.
			const post=Worker.prototype.postMessage;
			Worker.prototype.postMessage=function(data,...args){
				if(data?.spec && data.source instanceof NativeBlob){
					this.addEventListener("message",event=>{
						if(event.data?.result instanceof NativeBlob)window.benchResult=event.data.result;
						if(event.data?.error) window.guardWorkerError=String(event.data.error).slice(0,200);
						if(event.data?.script===false) window.guardBatches=(window.guardBatches||0)+1;
					});
				}
				return post.call(this,data,...args);
			};
			const observer=new MutationObserver(()=>{
				if(!modal.isConnected || modal.offsetHeight===0) {
					window.ended=performance.timeOrigin+performance.now();
					observer.disconnect();
					window.Blob=NativeBlob;
					Worker.prototype.postMessage=post;
					if(getFile) handles.getFile=getFile;
				}
			});
			observer.observe(document.body,{attributes:true,childList:true,subtree:true});
			document.addEventListener("click",()=>{
				window.started=performance.timeOrigin+performance.now();
				window.Blob=new Proxy(NativeBlob,{construct(ctor,args){
					const b=new ctor(...args);
					if(b.size>10*1024*1024 && (args[1]?.type==="application/json" || (args[0]?.length===1 && args[0][0] instanceof NativeBlob))) window.benchResult=b;
					return b;
				}});
			},{capture:true,once:true});
		});
		let streamed=false, rescans=0, sourceChunks=0, headersAt;
		page.on("response",response=>{
			const url=new URL(response.url()).pathname;
			if(url.endsWith("/preview") && response.headers()["content-type"]==="application/x-toolbox-json-result") {streamed=true;headersAt=Date.now();}
			if(url.endsWith("/compute/index")) rescans++;
			if(url.includes("/chunks/")) sourceChunks++;
		});
		const points=[];
		const tick=()=>points.push(sample(pid,service.pid));
		tick();
		let samplingError;
		const progress=process.env.GUARD_PROGRESS==="1"?setInterval(async()=>{
			const state=await page.evaluate(()=>({
				batches:window.guardBatches,workerError:window.guardWorkerError,uiError:window.guardUiError,
				footer:document.querySelector(".json-pipeline-actions")?.innerText.slice(-120),
				alert:document.querySelector(".ant-alert")?.innerText.slice(0,150)
			})).catch(()=>null);
			log({type:"progress",name,state});
		},15000):undefined;
		const timer=setInterval(()=>{try{tick();}catch(err){samplingError=err;clearInterval(timer);}},200);
		try {
			if(guard) await page.evaluate(()=>{
				const monitor=new MutationObserver(()=>{
					const err=document.querySelector(".ant-alert-error, .ant-message-error, .ant-alert[data-type=error]");
					if(err) window.guardUiError=err.innerText.slice(0,200);
				});
				monitor.observe(document.body,{childList:true,subtree:true});
			});
			await startButton.click();
			await Promise.race([
				dialog.waitFor({state:"hidden",timeout:1800000}),
				dialog.locator(".ant-alert-error").waitFor({timeout:1800000}).then(()=>{throw Error("Full run failed");}),
				...(guard?[page.waitForFunction(()=>window.guardWorkerError||window.guardUiError,null,{timeout:1800000,polling:1000}).then(()=>{throw Error("Guard run failed")})]:[])
			]);
		} catch(e) {
			if(guard) log({type:"runError",name,status:await page.evaluate(()=>({
				workerError:window.guardWorkerError,uiError:window.guardUiError,batches:window.guardBatches,
				alerts:[...document.querySelectorAll(".ant-alert")].map(el=>el.innerText.slice(0,200)),
				actions:[...document.querySelectorAll(".ant-modal .ant-btn")].map(el=>el.innerText.slice(0,25))
			})).catch(()=>null)});
			throw e;
		} finally { clearInterval(timer); clearInterval(progress); }
		if(samplingError) throw samplingError;
		const [start,end,fileReady]=await page.evaluate(()=>[window.started,window.ended,window.fileReady]);
		assert(end>start,"Missing click or close timestamp");
		const rss=summary(points,start,end);
		await panel.getByText("sample-转换.json",{exact:true}).first().waitFor();
		await page.locator(".continuous-json .cm-content").first().waitFor();
		log({type:"timing",name,ms:Math.round(end-start),rss,streamed});
		if(process.env.CHECK_STATS==="1" || guard){
			const dialog=page.locator(".ant-modal:visible");
			await page.getByText("查看诊断",{exact:true}).click();
			await dialog.getByText(/全文实际执行/).waitFor();
			const details=await dialog.innerText();
			log({type:"diagnosis",name,details});
			if(process.env.CHECK_STATS==="1")assert.equal(details.match(/原语言 0 条/g)?.length,3);
			await dialog.locator(".ant-btn-primary").click();
			await dialog.waitFor({state:"hidden"});
		}
		await page.evaluate(hashScript);
		if(guard) await page.evaluate(n=>window.guardRows=n,guardRows);
		const result=await page.evaluate(async verify=>{
			let blob=window.benchResult;
			if(!blob){
				const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle("json-script-tmp-v1");
				const files=[];
				for await(const entry of dir.values()){
					const file=await entry.getFile();
					if(file.size>10*1024*1024)files.push(file);
				}
				if(files.length===1)blob=files[0];
			}
			if(!blob) throw Error("Missing large result Blob");
			const reader=blob.stream().getReader();
			// Hash rows in order independently of outer object key ordering.
			// Keep numbers exact and the *inner serialized string* byte-sensitive.
			const decoder=new TextDecoder("utf-8",{fatal:true}),encoder=new TextEncoder();
			let chunk="",depth=0,quoted=false,escape=false,count=0,copies=0;
			function consume(text){
				let start=0, batch="";
				for(let i=0;i<text.length;i++){
					const c=text[i];
					if(quoted){if(escape)escape=false;else if(c==="\\")escape=true;else if(c==='"')quoted=false;continue}
					if(c==='"')quoted=true;
					else if(c==="["||c==="{"){
						if(depth++===1)start=i;
					}else if((c==="]"||c==="}") && --depth===1){
						const row=JSON.parse(chunk+text.slice(start,i+1),verify==="division"?undefined:(_,v,ctx)=>typeof v==="number"?JSON.rawJSON(ctx.source):v);
						if(verify==="guard"){
							if(row.quantity.rawJSON==="0")copies++;
						}else if(verify==="division"){
							if(row.quantity!==1 || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(row.create_time) ||
								!["price","amount","unit_price","one_price"].every(k=>Number.isFinite(row[k])))
								throw Error("Invalid division output at row "+count);
							window.rowsHash.update(window.rowDigest(encoder.encode(JSON.stringify(row)+"\n")));
							copies++;
						}else if(verify==="dialect"||verify==="edit"){
								if(!Array.isArray(row)||row.length!==4||Number(row[2].rawJSON)!==Number(row[1].rawJSON)+1||Number(row[3].rawJSON)!==(verify==="edit"?Number(row[1].rawJSON)+3:1.25))throw Error("Invalid transformed row "+count);
								copies++;
						}else if(verify==="date" ? JSON.isRawJSON(row.create_time) : typeof row.propertiesCopy==="string")copies++;
						count++;
						if(verify!=="division")batch+=JSON.stringify(row,(_,v)=>v && typeof v==="object" && !Array.isArray(v) && !JSON.isRawJSON(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v)+"\n";
						chunk="";
					}
				}
				if(depth>1)chunk+=text.slice(start);
				if(batch)window.rowsHash.update(encoder.encode(batch));
			}
			while(true) {
				const {done,value}=await reader.read();
				if(done) break;
				window.resultHash.update(value);if(verify)consume(decoder.decode(value,{stream:true}));
			}
			if(verify && (depth || (verify==="guard" ? count!==window.guardRows || !copies : count!==451435 || copies!==count)))throw Error('Unexpected rows or missing transformed values '+count+' / '+copies);
			return {count,copies,rowsHash:Array.from(window.rowsHash.digest(),b=>b.toString(16).padStart(2,'0')).join(''),bytes:blob.size,sha256:Array.from(window.resultHash.digest(),b=>b.toString(16).padStart(2,"0")).join("")};
		},guard?"guard":name.endsWith("-edit") ? "edit" : name.startsWith("division-") ? "division" : name.endsWith("-dialect") ? "dialect" : name==="javascript-date" ? "date" : name.endsWith("-stringify") && !mixed);
		const phase=(from,to)=>Math.max(0,...points.filter(p=>p.at>=from && p.at<=to).map(p=>p.combined-rss.combined.baseKiB));
		const phases=streamed && fileReady ? {
			untilHeadersMs:Math.round(headersAt-start),receiveMs:Math.round(fileReady-headersAt),openMs:Math.round(end-fileReady),
			peakIncreaseKiB:[phase(start,headersAt),phase(headersAt,fileReady),phase(fileReady,end)]
		}:undefined;
		log({type:"result",name,lang,mixed,diskProfile,phases,streamed,rescans,sourceChunks,ms:Math.round(end-start),rss,...result});
		if(process.env.ORIGINAL_JS==="1")assert(!streamed && sourceChunks>0,"Expected original JS runtime");
		if(process.env.REQUIRE_STREAM==="1") {
			assert(streamed,"Expected a native streaming response");
			assert.equal(rescans,0,"Result was uploaded for re-indexing");
		}
	} finally {
		if(context) await context.close();
		else await chrome.kill();
	}
}

const dir=await mkdtemp(resolve("rust-server/target/catch-bench-"));
let instance;
try {
	instance=await startStandalone(dir,{password,env:{...process.env,SUPER_TOOLBOX_TEST_BIN:join(packaged,"super-toolbox-server")}});
	const {base,request}=instance;
	const send=async (path,method,data)=>{
		const packet=await (await request(path,{method,headers:{"content-type":"application/json"},body:JSON.stringify(data)})).json();
		assert.equal(packet.code,200);
	};
	await cp(process.env.TEST_DIST || join(packaged,"web"),join(dir,"web"),{recursive:true});
	for(const lang of new Set(selected.map(c=>c.lang))) {
		const file=runtimeFiles[lang];
		if(file) {
			assert(SUPER_TOOLBOX_WASI_DIR,"Set SUPER_TOOLBOX_WASI_DIR to the WASI runtime directory");
			await cp(join(SUPER_TOOLBOX_WASI_DIR,file),join(dir,"web",file));
		}
	}
	await seed(send,base+"/jsonEditor/large/"+key);
	for(const test of selected) {
		log({type:"start",name:test.name,mixed});
		await runCase(test,instance,send);
	}
} finally {
	const service=instance?.service;
	if(service && service.exitCode===null && !service.signalCode) {
		const exited=once(service,"exit");
		service.kill();
		await exited;
	}
	await rm(dir,{recursive:true,force:true,maxRetries:3});
}
