// From project root: SOURCE_DB=... SUPER_TOOLBOX_WASI_DIR=... node client/json-catch-bench.mjs
// Optional CASES=name1,name2 and MIXED=1. Only the disposable instance receives writes.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {cp,mkdtemp,rm} from "node:fs/promises";
import {createRequire} from "node:module";
import {join,resolve} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {buildSync} from "esbuild";
import {startStandalone} from "../rust-server/tests/standalone.mjs";
import {cases} from "./json-catch-cases.mjs";

const {chromium}=createRequire(import.meta.url)("playwright-core");
const {SOURCE_DB,CASES,MIXED,SUPER_TOOLBOX_WASI_DIR}=process.env;
assert(SOURCE_DB,"Set SOURCE_DB to the source database");
const selected=CASES ? CASES.split(",").map(name=>cases.find(c=>c.name===name)) : cases;
assert(selected.length && selected.every(Boolean),"Unknown or empty case selection");
const packaged=resolve(process.env.TEST_PACKAGE || "rust-server/target/package");
const password=randomUUID(), key=randomUUID(), mixed=MIXED==="1";
const sourceBytes=444150242;
const runtimeFiles={python:"python-3.11.3.wasm",ruby:"ruby-3.2.0.wasm",php:"php-cgi-8.2.0.wasm"};
const log=value=>console.log(JSON.stringify(value));
const hashScript=buildSync({stdin:{
	contents:'import {sha256} from "@noble/hashes/sha2.js";globalThis.resultHash=sha256.create()',
	resolveDir:resolve("client")
},write:false,bundle:true,platform:"browser"}).outputFiles[0].text;

async function seed(send,url) {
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
	const chrome=await chromium.launchServer({channel:"chrome",headless:true,args:["--no-proxy-server"]});
	try {
		const browser=await chromium.connect(chrome.wsEndpoint());
		const page=await browser.newPage({viewport:{width:1440,height:900}});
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
		const dialog=page.locator(".ant-modal:visible");
		if(runtimeFiles[lang]) await dialog.getByText(/已缓存/).waitFor();
		await dialog.getByText("运行预览",{exact:true}).click();
		await dialog.getByText("样本 100 条").waitFor();
		const create=dialog.getByText("应用到新文档",{exact:true});
		await create.click({trial:true});
		await dialog.evaluate(modal=>{
			// Keep only the result reference, including a direct OPFS-backed File.
			const handles=window.FileSystemFileHandle?.prototype;
			const getFile=handles?.getFile;
			if(getFile) handles.getFile=async function(){
				const file=await getFile.call(this);
				if(file.size>10*1024*1024) window.benchResult=file;
				return file;
			};
			const NativeBlob=window.Blob;
			const observer=new MutationObserver(()=>{
				if(!modal.isConnected || modal.offsetHeight===0) {
					window.ended=performance.timeOrigin+performance.now();
					observer.disconnect();
					window.Blob=NativeBlob;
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
		let streamed=false, rescans=0, sourceChunks=0;
		page.on("response",response=>{
			const url=new URL(response.url()).pathname;
			if(url.endsWith("/preview") && response.headers()["content-type"]==="application/x-toolbox-json-result") streamed=true;
			if(url.endsWith("/compute/index")) rescans++;
			if(url.includes("/chunks/")) sourceChunks++;
		});
		const points=[];
		const tick=()=>points.push(sample(chrome.process().pid,service.pid));
		tick();
		let samplingError;
		const timer=setInterval(()=>{try{tick();}catch(err){samplingError=err;clearInterval(timer);}},200);
		try {
			await create.click();
			await Promise.race([
				dialog.waitFor({state:"hidden",timeout:360000}),
				dialog.locator(".ant-alert-error").waitFor({timeout:360000}).then(()=>{throw Error("Full run failed");})
			]);
		} finally { clearInterval(timer); }
		if(samplingError) throw samplingError;
		const [start,end]=await page.evaluate(()=>[window.started,window.ended]);
		assert(end>start,"Missing click or close timestamp");
		const rss=summary(points,start,end);
		await panel.getByText("sample-转换.json",{exact:true}).first().waitFor();
		await page.locator(".continuous-json .cm-content").first().waitFor();
		await page.evaluate(hashScript);
		const result=await page.evaluate(async()=>{
			const blob=window.benchResult;
			if(!blob) throw Error("Missing large result Blob");
			const reader=blob.stream().getReader();
			while(true) {
				const {done,value}=await reader.read();
				if(done) break;
				window.resultHash.update(value);
			}
			return {bytes:blob.size,sha256:Array.from(window.resultHash.digest(),b=>b.toString(16).padStart(2,"0")).join("")};
		});
		log({type:"result",name,lang,mixed,streamed,rescans,sourceChunks,ms:Math.round(end-start),rss,...result});
		if(process.env.REQUIRE_STREAM==="1") {
			assert(streamed,"Expected a native streaming response");
			assert.equal(rescans,0,"Result was uploaded for re-indexing");
		}
	} finally {
		await chrome.kill();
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
