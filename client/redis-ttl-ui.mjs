// Chrome UI regression using delayed Redis responses. No Redis writes.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
const {chromium} = createRequire(import.meta.url)("playwright");
const bundle = await build({
	stdin: {resolveDir:fileURLToPath(new URL(".", import.meta.url)), loader:"tsx", contents:`
		import {createRoot} from "react-dom/client";
		import {MemoryRouter} from "react-router-dom";
		import RedisPage from "./src/pages/RedisPage.tsx";
		import redis from "./src/http/redis.ts";
		import prefs from "./src/http/redisPreferences.ts";
		const success = result => ({success:true,code:200,result});
		const ok = result => async () => success(result);
		prefs.getRedisKeyFilterPreference=ok({locked:false,value:""});
		prefs.getRedisSelectedDbPreferences=ok({});
		window.probes=[];
		Object.assign(redis,{
			getConfigStatus:ok({connections:[{id:"fixture",name:"fixture",host:"localhost",port:6379}]}),
			getOverview:ok({databases:1,keyspace:[{db:0,keys:3,expires:3}]}),
			scanKeyTree:ok({nodes:["alpha","beta","gamma"].map(key=>({type:"leaf",key,keyType:"string",ttl:7200})),cursor:"0",hasMore:false}),
			getKeysMemory:ok({items:[]}),
			getKeyDetail:async (_,key)=>success({key,ttl:key==="gamma"?1:7200,type:"string",encoding:"utf8",value:"fixture"}),
			updateKeyTtl:()=>new Promise(resolve=>window.release=()=>resolve(success({}))),
			getKeyTtl:async (_,key)=>{
				window.probes.push(key);
				return success({key,exists:false,ttl:-2});
			}
		});
		createRoot(document.getElementById("root")).render(<MemoryRouter><RedisPage/></MemoryRouter>);
	`},
	bundle:true, write:false, jsx:"automatic", format:"esm", outdir:"out", define:{"process.env.NODE_ENV":'"production"'}
});
const browser = await chromium.launch({channel:"chrome",headless:true});
try {
	const page = await browser.newPage();
	page.setDefaultTimeout(6000);
	const errors=[];
	page.on("pageerror",e=>{errors.push(e.message);console.error(e.message)});
	await page.route("**/*",route=>route.fulfill({contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><div id="root"></div>'}));
	await page.goto("http://127.0.0.1:18081/");
	for(const file of bundle.outputFiles) {
		if(file.path.endsWith(".js")) await page.addScriptTag({type:"module",content:file.text});
		else if(file.path.endsWith(".css")) await page.addStyleTag({content:file.text});
	}
	const key=name=>page.locator(".redis-key-item-text").filter({hasText:name}).first().click();
	const edit=page.getByPlaceholder("留空=永不过期");
	await key("alpha");
	await edit.fill("25");
	await page.getByText("更新 TTL",{exact:true}).click();
	await page.waitForFunction(()=>!!window.release);
	await key("beta");
	await page.waitForFunction(()=>document.body.innerText.includes("剩余 7200s"));
	await edit.fill("42");
	await page.evaluate(()=>window.release());
	await page.waitForFunction(()=>document.body.innerText.includes("剩余 7199s"));
	assert.equal(await edit.inputValue(),"42");
	assert.deepEqual(await page.evaluate(()=>window.probes),[]);
	await key("gamma");
	await page.getByText("Key 已过期",{exact:true}).waitFor();
	assert.deepEqual(await page.evaluate(()=>window.probes),["gamma"]);
	assert.deepEqual(errors,[]);
	console.log("Redis UI passed: delayed TTL save cannot affect next key, countdown and server-confirmed expiry");
} finally {await browser.close()}
