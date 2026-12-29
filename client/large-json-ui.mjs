// Run after pnpm run build with SUPER_TOOLBOX_TEST_BIN set to the release server.
import {createRequire} from "node:module";
import {mkdtemp, cp, stat, open} from "node:fs/promises";
import {resolve,join} from "node:path";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {startStandalone} from "../rust-server/tests/standalone.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const dir = await mkdtemp(resolve("rust-server/target/json-ui-"));
const password = randomUUID();
const {service,base,request} = await startStandalone(dir,{password});
let browser, page;
try {
	await cp("app-client/dist",join(dir,"web"),{recursive:true});
	const remote = !!process.env.TEST_REMOTE_WEB;
	const origin = remote ? base.replace("127.0.0.1","toolbox.test") : base;
	browser = await chromium.launch({channel:"chrome",headless:true,args:["--no-proxy-server","--host-resolver-rules=MAP toolbox.test 127.0.0.1"]});
	page = await browser.newPage({viewport:{width:1500,height:900}});
	page.setDefaultTimeout(15000);
	page.on("pageerror",e => console.error(e.message.slice(0,150)));
	const calls = [];
	page.on("request",r=>{
		if (r.url().includes("/jsonEditor/")) calls.push(r.method()+" "+new URL(r.url()).pathname);
	});
	await page.addInitScript(()=>{
		window.engines = [];
		const send = window.fetch;
		window.fetch = async (input,opts) => {
			const url = input.url || String(input);
			if (!url.includes("/jsonEditor/compute/")) return send(input,opts);
			const op = url.endsWith("/index") ? "index" : (await input.clone().json()).op;
			const res = await send(input,opts);
			window.engines.push([op,(await res.clone().json()).success]);
			return res;
		};
	});
	await page.goto(origin+"/json-editor");
	await page.locator("#username").fill("root");
	if (await page.locator("#server").isVisible()) await page.locator("#server").fill(origin);
	await page.locator('input[type="password"]').fill(password);
	await page.locator('button[type="submit"]').click();
	await page.getByText("JSON 编辑器",{exact:true}).first().click();
	await page.locator(".json-editor-file-panel").waitFor();
	const drop = async (name,count) => page.locator(".json-editor-file-panel").evaluate((target,{name,count}) => {
		const record = '{"id":1234567890123456789,"name":"测试' + 'x'.repeat(550) + '"}';
		const block = Array(1000).fill(record).join(",");
		const dataTransfer = new DataTransfer();
		const parts = ["["];
		for (let i=0;i<count;i++) parts.push(i ? "," : "", i===3 ? block.replace("测试","匹配") : block);
		parts.push("]");
		const file = new File(parts,name,{type:"application/json"});
		dataTransfer.items.add(file);
		target.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
		return file.size;
	},{name,count});
	const list = async () => (await (await request(base+"/jsonEditor/files")).json()).result;
	const button = name => page.locator("button:visible").filter({hasText:new RegExp("^"+name+"$")});
	const status = text => page.getByTestId("json-save-status").filter({hasText:text}).waitFor();
	const replace = async (editor,text) => {
		await editor.focus();
		await page.keyboard.press("ControlOrMeta+a");
		const started = performance.now();
		await page.keyboard.insertText(text);
		await status("编辑中");
		return started;
	};
	const autoSave = async (editor,text,path,delay) => {
		const [sent,started] = await Promise.all([
			page.waitForRequest(r=>r.method()==="PUT" && r.url().endsWith(path)).then(()=>performance.now()),
			replace(editor,text)
		]);
		assert.ok(sent-started >= delay-100,`Expected ${delay} ms delay, got ${sent-started} ms`);
		await status("已保存");
	};
	const chunkWrites = () => calls.filter(x=>x.startsWith("PUT ") && x.includes("/chunks/")).length;
	const cancel = page.waitForRequest(r => r.method()==="DELETE" && r.url().includes("/jsonEditor/large/"));
	const staged = page.waitForRequest(r=>r.method()==="PUT" && r.url().includes("/chunks/"));
	await drop("cancel.json",100);
	await staged;
	await button("取消导入").click();
	await cancel;
	calls.length = 0;
	assert.equal((await list()).length,0);
	const bytes = await drop("orders.json",100);
	await button("导出完整文件").waitFor({timeout:90000});
	const [file] = await list();
	const chunkPath = i => "/jsonEditor/large/"+file.id+"/chunks/"+i;
	const read = async i => (await (await request(base+chunkPath(i))).json()).result;
	const immediateWrite = async (index,trigger) => {
		await Promise.all([
			page.waitForRequest(r=>r.method()==="PUT" && r.url().endsWith(chunkPath(index)),{timeout:1500}),
			trigger()
		]);
	};
	assert.equal(file.large.parts,100);
	assert.equal(file.large.bytes,bytes);
	console.log("Imported",bytes,"bytes");
	const firstBlock = page.locator('.continuous-json [data-index="0"] .cm-content');
	await firstBlock.waitFor();
	await status("已保存");
	assert.equal(await button("保存修改").count(),0);
	assert.equal(await firstBlock.locator(".cm-line").first().textContent(),"  {");
	await button("校验全文").click();
	await page.getByText("全部数据块校验通过").waitFor({timeout:60000});
	await page.getByPlaceholder("全文查找（区分大小写）").fill("匹配");
	await button("查找下一个").click();
	await page.locator('.continuous-json [data-index="3"] .cm-content:focus').waitFor();
	assert.equal(await page.evaluate(()=>getSelection().toString()),"匹配");
	await button("格式化").click();
	await firstBlock.waitFor();
	assert.equal(calls.filter(x=>x.startsWith("GET ") && x.includes("/chunks/")).length,0);
	assert.equal(calls.filter(x=>x.startsWith("PUT ") && x.includes("/chunks/")).length,100);
	const engines = await page.evaluate(()=>window.engines);
	if (remote) assert.equal(calls.filter(x=>x.includes("/compute/")).length,0);
	else for (const op of ["index","format","search","validate"]) assert.ok(engines.some(([k,ok])=>k===op && ok),op);
	console.log(remote ? "Remote Worker" : "Local Rust","verified. No chunk re-downloads.");
	await firstBlock.locator(".cm-line").first().click();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.press("Backspace");
	await button("校验全文").click();
	await page.getByText(/每块至少保留一个成员/).first().waitFor();
	await status("格式错误");
	assert.equal(chunkWrites(),100);
	await firstBlock.focus();
	await page.keyboard.press("ControlOrMeta+z");
	await firstBlock.locator(".cm-line").first().waitFor();
	await status("已保存");
	assert.equal(chunkWrites(),100);
	await autoSave(firstBlock,'{"updated":true}',chunkPath(0),2000);
	assert.equal(chunkWrites(),101);
	assert.equal((await read(0)).text,'{"updated":true}');
	await page.getByPlaceholder("全文查找（区分大小写）").fill("true");
	await button("查找下一个").click();
	await page.waitForFunction(()=>getSelection().toString()==="true");
	assert.equal(calls.filter(x=>x.startsWith("GET ") && x.includes("/chunks/")).length,0);
	if (remote) assert.equal(calls.filter(x=>x.includes("/compute/")).length,0);
	// Hold one save response so the in-flight state is observable, then fail it.
	const failed = Promise.withResolvers();
	await page.route("**"+chunkPath(0),async route => {
		await failed.promise;
		await route.fulfill({json:{code:500,success:false,message:"模拟保存失败"}});
	},{times:1});
	await replace(firstBlock,'{"retry":true}');
	try {
		await immediateWrite(0,()=>page.keyboard.press("ControlOrMeta+s"));
		await status("保存中");
	} finally { failed.resolve(); }
	await status("保存失败");
	assert.equal((await read(0)).text,'{"updated":true}');
	assert.match(await firstBlock.textContent(),/retry/);
	await button("重试保存").click();
	await status("已保存");
	assert.equal((await read(0)).text,'{"retry":true}');
	await replace(firstBlock,'{"updated":true}');
	await immediateWrite(0,()=>page.getByText("分页模式",{exact:true}).click());
	const content = page.locator(".json-editor-panel .cm-content").first();
	await content.waitFor();
	await status("已保存");
	assert.equal(await button("保存本页").count(),0);
	assert.equal((await read(0)).text,'{"updated":true}');
	await page.locator(".ant-pagination-item-2").click();
	await page.locator(".ant-pagination-item-2.ant-pagination-item-active").waitFor();
	await page.waitForFunction(()=>document.querySelectorAll(".json-editor-panel .cm-line").length>2);
	const beforeInvalid = chunkWrites();
	await replace(content,'[{"changed":}]');
	await page.locator(".ant-pagination-item-3").click();
	await status("格式错误");
	await page.locator(".ant-pagination-item-2.ant-pagination-item-active").waitFor();
	assert.equal(chunkWrites(),beforeInvalid);
	await autoSave(content,'[{"pending":true}]',chunkPath(1),2000);
	assert.equal((await read(1)).text,'{"pending":true}');
	// Save immediately, before the text editor's internal change debounce.
	// Drop the successful response to force a revision conflict on retry.
	await page.route("**"+chunkPath(1),async route=>{
		const actual = await request(base+chunkPath(1),{
			method:"PUT",headers:{"content-type":"application/json"},body:route.request().postData()
		});
		assert.ok((await actual.json()).success);
		await route.abort("failed");
	},{times:1});
	await content.focus();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.insertText('[{"committed":true}]');
	await immediateWrite(1,()=>page.keyboard.press("ControlOrMeta+s"));
	await status("保存失败");
	const committed = await read(1);
	assert.equal(committed.text,'{"committed":true}');
	await button("重试保存").click();
	await status("已保存");
	assert.equal((await read(1)).revision,committed.revision);
	await replace(content,'[{"changed":true}]');
	await immediateWrite(1,()=>page.locator(".ant-pagination-item-3").click());
	await page.locator(".ant-pagination-item-3.ant-pagination-item-active").waitFor();
	await status("已保存");
	assert.equal((await read(1)).text,'{"changed":true}');
	assert.equal((await read(0)).text,'{"updated":true}');
	assert.ok((await read(2)).text.includes("1234567890123456789"));
	await page.reload();
	await firstBlock.waitFor();
	const download = page.waitForEvent("download",{timeout:90000});
	await button("导出完整文件").click();
	const path = await (await download).path();
	const first = await read(2);
	assert.equal((await stat(path)).size,bytes-2*Buffer.byteLength(first.text)+Buffer.byteLength('{"updated":true}{"changed":true}'));
	const fd = await open(path);
	try {
		const prefix = Buffer.alloc(100);
		await fd.read(prefix,0,100,0);
		assert.ok(prefix.toString().startsWith('[{"updated":true},{"changed":true},{"id":1234567890123456789'));
	} finally { await fd.close(); }
	await drop("small.json",0);
	await content.waitFor();
	await status("已保存");
	const small = (await list()).find(f=>f.name==="small.json");
	const smallPath = "/jsonEditor/files/"+small.id;
	const readSmall = async () => (await (await request(base+smallPath)).json()).result.json_text;
	await replace(content,'{"small":}');
	await status("格式错误");
	assert.equal(calls.filter(x=>x.startsWith("PUT ") && x.endsWith(smallPath)).length,0);
	assert.deepEqual(JSON.parse(await readSmall()),[]);
	await autoSave(content,'{"small":true}',smallPath,500);
	assert.deepEqual(JSON.parse(await readSmall()),{small:true});
	await content.focus();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.insertText('{"key":"快捷保存"}');
	await Promise.all([page.waitForRequest(r=>r.method()==="PUT" && r.url().endsWith(smallPath),{timeout:650}),
		page.keyboard.press("ControlOrMeta+s")]);
	await status("已保存");
	assert.equal(JSON.parse(await readSmall()).key,"快捷保存");
	const medium = JSON.stringify(Array(1100).fill("x".repeat(1000)),null,2);
	await autoSave(content,medium,smallPath,1500);
	assert.ok(await readSmall()===medium,"The entire 1–10 MiB draft should persist");
	assert.equal((await list()).find(f=>f.id===small.id).bytes,Buffer.byteLength(medium));
	await page.getByText(/2 个文件 · 已存内容 [0-9.]+ MiB/).waitFor();
	console.log("Autosave, validation, retry, shortcuts and navigation passed");
	if (process.env.TEST_LARGE_PREVIEW) {
		const editable = await drop("paged.json",180);
		assert.ok(editable > 100 * 1024 * 1024 && editable <= 200 * 1024 * 1024);
		await page.locator(".json-editor-file-item.active").getByText("paged.json",{exact:true}).waitFor({timeout:90000});
		const paged = (await list()).find(f=>f.name==="paged.json");
		await content.waitFor();
		const path = "/jsonEditor/large/"+paged.id+"/chunks/0";
		await autoSave(content,'[{"large":true}]',path,3000);
		assert.equal((await (await request(base+path)).json()).result.text,'{"large":true}');
		console.log("3s paged autosave passed",editable);
		const size = await drop("preview.json",360);
		assert.ok(size > 200 * 1024 * 1024);
		await page.getByText(/超过 200 MiB/).waitFor({timeout:120000});
		assert.equal(await button("保存本页").count(),0);
		await page.locator(".ant-pagination-item-360").click();
		await page.locator(".json-editor-page pre").waitFor();
		assert.match(await page.locator(".json-editor-page pre").textContent(),/1234567890123456789/);
		console.log("Read-only preview passed",size);
	}
	console.log("Large JSON UI passed");
} catch(e) {
	console.error((await page?.locator("body").innerText())?.slice(0,420),await page?.locator("button:visible").allTextContents());
	throw e;
} finally { await browser?.close(); service.kill(); }
