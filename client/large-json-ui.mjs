// Run after pnpm run build with SUPER_TOOLBOX_TEST_BIN set to the release server.
import {createRequire} from "node:module";
import {mkdtemp, rm, cp, stat, open, readFile} from "node:fs/promises";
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
	browser = await chromium.launch({channel:"chrome",headless:true,args:["--no-proxy-server",...(remote ? ["--unsafely-treat-insecure-origin-as-secure="+origin] : []),"--host-resolver-rules=MAP toolbox.test 127.0.0.1"]});
	page = await browser.newPage({viewport:{width:1500,height:900}});
	page.setDefaultTimeout(15000);
	page.on("pageerror",e => console.error(e.message.slice(0,150)));
	const calls = [];
	page.on("request",r=>{
		if (r.url().includes("/jsonEditor/")) calls.push(r.method()+" "+new URL(r.url()).pathname);
	});
	await page.addInitScript(()=>{
		window.engines = [];
		Object.defineProperty(navigator,"clipboard",{value:{writeText:async text=>{window.lastCopy=text;}}});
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
		for (let i=0;i<count;i++) parts.push(i ? "," : "", i===3 || (name==="cancel.json" && [20,99].includes(i)) ? block.replace("测试","匹配") :
			i===1 && name==="cancel.json" ? block.replace('{"id":','{"list":[10,20],"id":') : block);
		parts.push("]");
		const file = new File(name==="raw.json" ? ['["开头',"x".repeat(11*1024*1024),'结尾"]'] : parts,name,{type:"application/json"});
		dataTransfer.items.add(file);
		target.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
		return file.size;
	},{name,count});
	const list = async () => (await (await request(base+"/jsonEditor/files")).json()).result;
	const button = name => ["导出完整文件","校验全文","撤销","重做","保存"].includes(name) ? page.locator(".continuous-toolbar").getByTitle(name,{exact:true}) : page.locator("button:visible").filter({hasText:new RegExp("^"+Array.from(name).join("\\s*")+"$")});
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
	const upload = async () => {
		const button = page.getByRole("button",{name:/上\s*传(云端)?$/}).last();
		await button.click();
		await button.waitFor({state:"detached",timeout:120000});
	};
	await drop("cancel.json",100);
	// Edit before uploading. Recycle the original row immediately, then switch
	// representations without waiting for an autosave or loading the whole file.
	const localScroll = page.locator(".continuous-json");
	const localFirst = localScroll.locator('[data-index="0"] .cm-content');
	const localMenu = page.locator(".continuous-toolbar");
	await localFirst.waitFor({timeout:90000});
	const lineLabel = index => localScroll.locator('[data-index="'+index+'"] .cm-lineNumbers .cm-gutterElement:visible').first();
	const numberAt = async (locator,n) => {
		await locator.waitFor();
		assert.equal((await locator.textContent()).trim(),String(n));
	};
	await numberAt(lineLabel(0),2);
	const noPaging = async () => {
		assert.equal(await page.locator(".ant-pagination").count(),0);
		assert.equal(await page.getByText(/^(分页模式|完整模式)$/).count(),0);
	};
	await noPaging();
	await numberAt(localScroll.locator(".continuous-json-boundary span").first(),1);
	// Compare the actual digits, excluding gutter padding and the fold column.
	const digitRight = locator => locator.evaluate(el=>{
		const range = document.createRange();
		range.selectNodeContents(el);
		return range.getBoundingClientRect().right;
	});
	const firstRight = await digitRight(localScroll.locator(".continuous-json-boundary span").first());
	const secondRight = await digitRight(lineLabel(0));
	assert.ok(Math.abs(firstRight-secondRight)<=1, "Misaligned line numbers: "+firstRight+" vs "+secondRight);
	assert.equal(await localScroll.locator(".block-label").count(),0);
	if(process.env.TEST_ROOT_SEARCH) {
		const first=localScroll.locator(".root-start");
		await first.locator(".root-fold").click();
		await localFirst.waitFor({state:"detached"});
		await first.getByText(/100,000/).waitFor();
		await first.locator("b").click();
		await localScroll.locator('.cm-content:focus').waitFor();
		await page.keyboard.insertText('{"id":"start"},');
		await localFirst.filter({hasText:"start"}).waitFor();
		await localScroll.evaluate(el=>el.scrollTop=el.scrollHeight);
		const last=localScroll.locator(".root-end b");
		await last.click();
		await localScroll.locator('[data-index="99"] .cm-content:focus').waitFor();
		await page.keyboard.insertText(',{"id":"atEnd"}');
		await localScroll.locator('[data-index="99"] .cm-content').filter({hasText:"atEnd"}).waitFor();
		await page.keyboard.press("Meta+f");
		const field=page.getByPlaceholder("查找内容");
		await field.fill("匹配");
		await button("全部").click();
		await page.locator(".continuous-search output").filter({hasText:"共 3 处"}).waitFor({timeout:60000});
		await button("下一个").click();
		await page.waitForFunction(()=>getSelection().toString()==="匹配");
		await page.waitForTimeout(550);
		const inside=await localScroll.evaluate(el=>{
			const hit=getSelection().getRangeAt(0).getBoundingClientRect(),view=el.getBoundingClientRect();
			return hit.top>=view.top && hit.bottom<=view.bottom;
		});
		assert(inside);
		await localScroll.locator(".json-global-hit").first().waitFor();
		await page.getByLabel("正则表达式").check();
		await field.fill("atE.d");
		await button("下一个").click();
		await page.waitForFunction(()=>getSelection().toString()==="atEnd");
		await page.getByLabel("正则表达式").uncheck();
		await field.fill("[");
		await button("下一个").click();
		await first.locator("b.root-match").waitFor();
		await field.press("Escape");
		await first.hover();
		await first.locator(".root-clear").click();
		await page.locator(".ant-modal-confirm .ant-btn-dangerous").click();
		await localScroll.waitFor({state:"detached"});
		await page.locator(".cm-content:visible").first().focus();
		await page.keyboard.press("Meta+z");
		await localFirst.filter({hasText:"start"}).waitFor({timeout:60000});
		console.log("Fold, edit edges, find, regex, root, clear and undo passed");
		await localScroll.evaluate(el=>el.scrollTop=0);
		await localMenu.locator(".jse-collapse-all").click();
		await first.locator('[aria-expanded=false]').waitFor();
		await localMenu.getByTitle("全文查找").click();
		await field.fill("匹配");
		await button("下一个").click();
		await page.waitForFunction(()=>getSelection().toString()==="匹配");
		await field.press("Escape");
		await page.locator(".json-editor-file-panel").evaluate(target=>{
			const dataTransfer=new DataTransfer();
			const values=Array.from({length:21000},(_,i)=>'"key'+i+'":{"value":"'+(i===17550?'deep-needle':'x'.repeat(550))+'"}');
			dataTransfer.items.add(new File(['{',values.join(','),'}'],"root-object.json",{type:"application/json"}));
			target.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
		});
		await first.locator("b").filter({hasText:"{"}).waitFor();
		await first.locator(".root-fold").click();
		await first.locator(".root-summary").waitFor();
		await localMenu.getByTitle("全文查找").click();
		await field.fill("deep-needle");
		await button("下一个").click();
		await page.waitForFunction(()=>getSelection().toString()==="deep-needle");
		await page.waitForTimeout(700);
		assert(await localScroll.evaluate(el=>{
			const hit=getSelection().getRangeAt(0).getBoundingClientRect(),view=el.getBoundingClientRect();
			return hit.top>=view.top && hit.bottom<=view.bottom;
		}));
		console.log("Folded nested match and deep object jump passed");
	} else {
	await localFirst.focus();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.insertText('{"id":1234567890123456789,"name":"before-edit"}');
	await localScroll.evaluate(el=>el.scrollTop=el.scrollHeight);
	await localFirst.waitFor({state:"detached"});
	await localScroll.locator('[data-index="99"] .cm-content').waitFor();
	await localScroll.evaluate(el=>el.scrollTop=0);
	await localFirst.filter({hasText:"before-edit"}).waitFor();
	await numberAt(lineLabel(1),3);
	const replaceFirst = async value => {
		await localFirst.focus();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.insertText(value);
	};
	const entry='{"id":1234567890123456789,"name":"before-edit"}';
	await replaceFirst(entry+',\n{"id":2,"name":"second","nested":[1,2]}');
	await lineLabel(1).filter({hasText:/^4$/}).waitFor();
	await localMenu.getByText("树形视图",{exact:true}).click();
	const topIndex = i=>localScroll.locator('[data-index="'+i+'"] .jse-root > .jse-items > .jse-json-node').first().locator(".jse-index").first();
	await numberAt(topIndex(1),2);
	const nested = localScroll.locator('[data-index="1"] [data-path="%2F0%2Flist"]');
	await nested.waitFor();
	if (!await nested.locator(".jse-items").count()) await nested.locator("button.jse-expand").first().click();
	await numberAt(nested.locator(".jse-index").first(),0);
	await localScroll.evaluate(el=>el.scrollTop=0);
	assert.equal(await localScroll.locator(".jse-root > .jse-header-outer:visible").count(),0);
	await localMenu.getByText("文本视图",{exact:true}).click();
	await replaceFirst(entry+",");
	await localScroll.evaluate(el=>el.scrollTop=el.scrollHeight);
	await localFirst.waitFor({state:"detached"});
	await localScroll.locator('[data-index="99"] .cm-content').waitFor();
	await localMenu.getByText("树形视图",{exact:true}).click();
	await page.getByText("请先修正当前的 JSON 格式").waitFor();
	await localScroll.evaluate(el=>el.scrollTop=0);
	await localFirst.waitFor();
	await replaceFirst(entry);
	for (const [label,from,to] of [["树形视图","before-edit","tree-edit"],["表格视图","tree-edit","table-edit"]]) {
		await localMenu.getByText(label,{exact:true}).click();
		const block=localScroll.locator('[data-index="0"]');
		if (label==="树形视图") await numberAt(topIndex(1),1);
		else await numberAt(localScroll.locator('[data-index="1"] .jse-table-cell-gutter').first(),1);
		await block.getByText(from,{exact:true}).first().dblclick();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.insertText(to);
		await page.keyboard.press("Enter");
		await block.getByText(to,{exact:true}).first().waitFor();
	}
	await localMenu.getByText("文本视图",{exact:true}).click();
	await localFirst.filter({hasText:"table-edit"}).waitFor();
	assert.match(await localFirst.textContent(),/1234567890123456789/);
	assert.equal(chunkWrites(),0);
	console.log("Virtual row recycling, tree and table edits preserved");
	const query = page.getByPlaceholder("查找内容",{exact:true});
	const replacement = page.getByPlaceholder("替换为",{exact:true});
	const search = async (direction,index,text) => {
		console.log("Searching",direction,index,text);
		await button(direction).click();
		await page.waitForFunction(({index,text})=>{
			const editor = document.querySelector('.continuous-json [data-index="'+index+'"] .cm-content:focus');
			return editor && getSelection().toString()===text;
		},{index,text},{timeout:60000});
	};
	await localFirst.focus();
	await page.keyboard.press("Control+f");
	await query.waitFor();
	await page.waitForFunction(()=>document.activeElement?.getAttribute("placeholder")==="查找内容");
	await query.press("Escape");
	await query.waitFor({state:"hidden"});
	await localFirst.focus();
	await page.keyboard.press("Meta+f");
	await query.waitFor();
	await query.fill("匹配");
	await replacement.fill("单次更新");
	await search("下一个",3,"匹配");
	await search("下一个",20,"匹配");
	await search("上一个",3,"匹配");
	await button("替换").click();
	await localScroll.locator('[data-index="3"] .cm-content').filter({hasText:"单次更新"}).waitFor();
	await replacement.fill("批量更新");
	await button("全部替换").click();
	await query.fill("批量更新",{timeout:90000});
	await search("下一个",20,"批量更新");
	await search("下一个",99,"批量更新");
	await query.fill("单次更新");
	await search("下一个",3,"单次更新");
	await query.press("Escape");
	await query.waitFor({state:"hidden"});
	assert.equal(chunkWrites(),0);
	console.log("Chinese find, previous/next and cross-block replacement passed");
	await button("导出完整文件").waitFor({timeout:90000});
	assert.equal((await list()).length,0);
	const cancel = page.waitForRequest(r => r.method()==="DELETE" && r.url().includes("/jsonEditor/large/"));
	const staged = page.waitForRequest(r=>r.method()==="PUT" && r.url().includes("/chunks/"));
	await page.getByRole("button",{name:/上\s*传(云端)?$/}).last().click();
	await staged;
	await button("取消上传").click();
	await cancel;
	await page.waitForFunction(()=>!document.querySelector(".json-editor-page[inert]"));
	await drop("raw.json",0);
	const raw = page.locator(".continuous-raw-text");
	await raw.filter({hasText:"开头"}).first().waitFor({timeout:60000});
	await noPaging();
	assert.equal(await raw.first().evaluate(el=>el.isContentEditable),false);
	assert.equal(await localScroll.locator(".cm-content").count(),0);
	await localScroll.evaluate(el=>el.scrollTop=el.scrollHeight);
	await raw.filter({hasText:"结尾"}).last().waitFor({timeout:60000});
	console.log("Oversize member rendered as continuous read-only text");
	await page.reload();
	await page.locator(".json-editor-file-panel").waitFor();
	calls.length = 0;
	assert.equal((await list()).length,0);
	const bytes = await drop("orders.json",100);
	await button("导出完整文件").waitFor({timeout:90000});
	assert.equal((await list()).length,0);
	await upload();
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
	const menu = page.locator(".continuous-toolbar");
	const viewport = page.locator(".continuous-json");
	await numberAt(lineLabel(1),4002);
	const beforeViews = chunkWrites();
	for (const [label,selector] of [["树形视图",".jse-tree-mode"],["表格视图",".jse-table-mode"]]) {
		await menu.getByText(label,{exact:true}).click();
		for (const index of [0,1]) {
			const block = viewport.locator(`[data-index="${index}"] ${selector}`);
			const id = block.getByText("1234567890123456789",{exact:true}).first();
			await id.scrollIntoViewIfNeeded();
			await id.waitFor();
			assert.equal(await menu.count(),1);
			if (label==="树形视图") await numberAt(topIndex(index),1000*index);
			else {
				await numberAt(block.locator(".jse-table-cell-gutter").first(),1000*index);
				assert.equal(await page.locator(".continuous-table-header:visible").count(),1);
				assert.deepEqual(await page.locator(".continuous-table-header span").allTextContents(),["id","name"]);
				assert.equal(await viewport.locator(".jse-table-row-header:visible").count(),0);
			}
			assert.ok(await id.evaluate(el=>{
				const bounds = el.closest(".continuous-json").getBoundingClientRect();
				const rect = el.getBoundingClientRect();
				return rect.top>=bounds.top && rect.bottom<=bounds.bottom;
			}));
			assert.ok(await block.locator(".jse-contents").first().evaluate(el=>el.scrollHeight<=el.clientHeight+1));
		}
		assert.ok(await viewport.evaluate(el=>el.scrollTop>0));
		await viewport.evaluate(el=>el.scrollTop=0);
		await viewport.locator(`[data-index="0"] ${selector}`).waitFor();
	}
	await menu.getByText("文本视图",{exact:true}).click();
	await firstBlock.waitFor();
	assert.match(await firstBlock.textContent(),/1234567890123456789/);
	await status("已保存");
	assert.equal(chunkWrites(),beforeViews);
	await button("校验全文").click();
	await page.getByText("全文校验通过").waitFor({timeout:60000});
	await menu.getByTitle("全文查找").click();
	await query.fill("匹配");
	await search("下一个",3,"匹配");
	await query.press("Escape");
	assert.equal(await page.getByRole("button",{name:/^复\s*制$/}).isDisabled(),true);
	assert.equal(await button("复制当前页").count(),0);
	await button("格式化").click();
	await viewport.evaluate(el=>el.scrollTop=0);
	await firstBlock.waitFor();
	assert.ok(calls.filter(x=>x.startsWith("GET ") && x.includes("/chunks/")).length>0);
	assert.equal(calls.filter(x=>x.startsWith("PUT ") && x.includes("/chunks/")).length,100);
	const engines = await page.evaluate(()=>window.engines);
	if (remote) assert.equal(calls.filter(x=>x.includes("/compute/")).length,0);
	else for (const op of ["index","format","search","validate"]) assert.ok(engines.some(([k,ok])=>k===op && ok),op);
	console.log(remote ? "Remote Worker" : "Local Rust","verified. Cloud chunks fetched on demand.");
	await firstBlock.locator(".cm-line").first().click();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.press("Backspace");
	await button("校验全文").click();
	await page.getByText(/请至少保留一个成员/).first().waitFor();
	await status("格式错误");
	assert.equal(chunkWrites(),100);
	await firstBlock.focus();
	await page.keyboard.press("ControlOrMeta+z");
	await firstBlock.locator(".cm-line").first().waitFor();
	await status("已保存");
	assert.equal(chunkWrites(),100);
	await button("重做").click();
	await status("格式错误");
	await button("撤销").click();
	await status("已保存");
	assert.equal(chunkWrites(),100,"invalid history must not write cloud data");
	await autoSave(firstBlock,'{"updated":true}',chunkPath(0),2000);
	assert.equal(chunkWrites(),101);
	assert.equal((await read(0)).text,'{"updated":true}');
	await menu.getByTitle("全文查找").click();
	await query.fill("true");
	await search("下一个",0,"true");
	await query.press("Escape");
	assert.ok(calls.filter(x=>x.startsWith("GET ") && x.includes("/chunks/")).length>0);
	if (remote) assert.equal(calls.filter(x=>x.includes("/compute/")).length,0);
	// Hold one save response so the in-flight state is observable, then fail it.
	const failed = Promise.withResolvers();
	const interceptWrite = async (index,handler)=>{
		const pattern="**"+chunkPath(index);
		const routePut=async route=>{
			if(route.request().method()!=="PUT") return route.continue();
			await handler(route);
			await page.unroute(pattern,routePut);
		};
		await page.route(pattern,routePut);
	};
	await interceptWrite(0,async route => {
		await failed.promise;
		await route.fulfill({json:{code:500,success:false,message:"模拟保存失败"}});
	});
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
	await replace(firstBlock,'{"name":"pending-cell","id":1234567890123456789}');
	await menu.getByText("表格视图",{exact:true}).click();
	await viewport.locator('[data-index="0"]').getByText("pending-cell",{exact:true}).first().dblclick();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.insertText("saved-cell");
	await immediateWrite(0,()=>page.keyboard.press("ControlOrMeta+s"));
	await status("已保存");
	const savedCell=(await read(0)).text;
	assert.match(savedCell,/saved-cell/);
	assert.match(savedCell,/1234567890123456789/);
	await menu.getByText("文本视图",{exact:true}).click();
	await firstBlock.filter({hasText:"saved-cell"}).waitFor();
	console.log("Shortcut committed active cell with exact number");
	await replace(firstBlock,'{"updated":true}');
	await immediateWrite(0,()=>page.keyboard.press("ControlOrMeta+s"));
	await status("已保存");
	await noPaging();
	assert.equal(await button("保存本页").count(),0);
	assert.equal((await read(0)).text,'{"updated":true}');
	const secondBlock = viewport.locator('[data-index="1"] .cm-content');
	await secondBlock.locator(".cm-line").first().click();
	const beforeInvalid = chunkWrites();
	await replace(secondBlock,'{"changed":}');
	await page.keyboard.press("ControlOrMeta+s");
	await status("格式错误");
	await secondBlock.filter({hasText:"changed"}).waitFor();
	assert.equal(chunkWrites(),beforeInvalid);
	await autoSave(secondBlock,'{"pending":true}',chunkPath(1),2000);
	assert.equal((await read(1)).text,'{"pending":true}');
	// Save immediately, before the text editor's internal change debounce.
	// Drop the successful response to force a revision conflict on retry.
	await interceptWrite(1,async route=>{
		const actual = await request(base+chunkPath(1),{
			method:"PUT",headers:{"content-type":"application/json"},body:route.request().postData()
		});
		assert.ok((await actual.json()).success);
		await route.abort("failed");
	});
	await secondBlock.focus();
	await page.keyboard.press("ControlOrMeta+a");
	await page.keyboard.insertText('{"committed":true}');
	await immediateWrite(1,()=>page.keyboard.press("ControlOrMeta+s"));
	await status("保存失败");
	const committed = await read(1);
	assert.equal(committed.text,'{"committed":true}');
	await button("重试保存").click();
	await status("已保存");
	assert.equal((await read(1)).revision,committed.revision);
	await replace(secondBlock,'{"changed":true}');
	await immediateWrite(1,()=>button("保存").click());
	await status("已保存");
	assert.equal((await read(1)).text,'{"changed":true}');
	assert.equal((await read(0)).text,'{"updated":true}');
	assert.ok((await read(2)).text.includes("1234567890123456789"));
	await page.reload();
	await secondBlock.filter({hasText:"changed"}).waitFor();
	await noPaging();
	const metrics = await (await request(base+"/jsonEditor/large/"+file.id+"/metrics")).json();
	assert.deepEqual(metrics.result.metrics.slice(0,3),[[1,3],[1,3],[1000,4000]]);
	assert.equal(metrics.result.metrics.length,100);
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
	const item = name => page.locator(".json-editor-file-item").filter({hasText:name});
	const noSave = async () => assert.equal(await page.getByRole("button",{name:/^保\s*存$/}).count(),0);
	const content = page.locator(".json-editor-panel .cm-content").first();
	const editLocal = async text => {
		await content.focus();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.insertText(text);
		await status("未保存");
	};
	const exportLocal = async () => {
		const [download] = await Promise.all([
			page.waitForEvent("download"),
			page.locator(".json-editor-panel").getByRole("button",{name:"导出",exact:true}).click({timeout:3000})
		]);
		return JSON.parse(await readFile(await download.path(),"utf8"));
	};
	await drop("small.json",0);
	await item("small.json").getByRole("img",{name:"临时文件",exact:true}).waitFor();
	await noSave();
	const memoryPanel=page.locator(".json-editor-panel");
	const memoryMenu=memoryPanel.locator(".jse-menu:visible");
	await memoryMenu.waitFor();
	assert.equal(await memoryMenu.getByText("仅内存，刷新后丢失").count(),0);
	await item("small.json").locator(".anticon-hourglass").hover();
	await page.getByRole("tooltip").filter({hasText:"刷新后丢失"}).waitFor();
	await page.mouse.move(0,0);
	const layouts=new Set();
	for (const width of [920,855,684]) {
		await memoryPanel.evaluate((el,w)=>el.style.maxWidth=w+"px",width);
		const bounds=await memoryMenu.boundingBox();
		const files=await memoryMenu.locator(".json-file-actions").boundingBox();
		const wrapped=files.y>bounds.y+24;
		layouts.add(wrapped);
		if(wrapped) {
			const start=await memoryMenu.evaluate((el,y)=>Math.min(...Array.from(el.querySelectorAll(".json-document-actions > *"))
				.map(b=>b.getBoundingClientRect()).filter(b=>Math.abs(b.y-y)<6).map(b=>b.x)),files.y);
			assert.ok(start-bounds.x<12,"wrapped memory controls start at the left");
		}
	}
	assert.equal(layouts.size,2,"tested single and multiple rows");
	await memoryPanel.evaluate(el=>el.style.removeProperty("max-width"));
	await editLocal('{"memory":42}');
	await page.keyboard.press("ControlOrMeta+s");
	await item("orders.json").click();
	await secondBlock.filter({hasText:"changed"}).waitFor();
	await item("small.json").click();
	await status("未保存");
	await noSave();
	assert.deepEqual(await exportLocal(),{memory:42});
	assert.equal((await list()).length,1);
	const menuUpload=async name=>{
		await item(name).locator("button").click();
		await page.getByRole("menuitem",{name:/上传云端/}).click();
		await item(name).getByRole("img",{name:"临时文件",exact:true}).waitFor({state:"hidden"});
		await item(name).getByRole("img",{name:"云端文件",exact:true}).waitFor();
	};
	await item("orders.json").click();
	await secondBlock.filter({hasText:"changed"}).waitFor();
	await menuUpload("small.json");
	assert.ok(await item("orders.json").evaluate(el=>el.classList.contains("active")));
	await item("small.json").locator("button").click();
	await page.getByRole("menuitem",{name:/重命名/}).waitFor();
	assert.equal(await page.getByRole("menuitem",{name:/上传云端/}).count(),0);
	await page.keyboard.press("Escape");
	await item("small.json").click();
	await content.waitFor();
	const small = (await list()).find(f=>f.name==="small.json");
	const smallPath = "/jsonEditor/files/"+small.id;
	const readSmall = async () => (await (await request(base+smallPath)).json()).result.json_text;
	const cloudSave=memoryPanel.getByRole("button",{name:"保存",exact:true});
	assert.ok(await cloudSave.isDisabled(),"clean cloud file");
	await replace(content,'{"small":}');
	await status("格式错误");
	assert.ok(await cloudSave.isDisabled(),"invalid draft");
	assert.equal(calls.filter(x=>x.startsWith("PUT ") && x.endsWith(smallPath)).length,0);
	assert.deepEqual(JSON.parse(await readSmall()),{memory:42});
	await autoSave(content,'{"small":true}',smallPath,500);
	assert.deepEqual(JSON.parse(await readSmall()),{small:true});
	assert.ok(await cloudSave.isDisabled(),"autosave completed");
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
		const editable = await drop("editable.json",180);
		assert.ok(editable > 100 * 1024 * 1024 && editable <= 200 * 1024 * 1024);
		await page.locator(".json-editor-file-item.active").getByText("editable.json",{exact:true}).waitFor({timeout:90000});
		await upload();
		const editableFile = (await list()).find(f=>f.name==="editable.json");
		await firstBlock.waitFor();
		await noPaging();
		const path = "/jsonEditor/large/"+editableFile.id+"/chunks/0";
		await autoSave(firstBlock,'{"large":true}',path,3000);
		assert.equal((await (await request(base+path)).json()).result.text,'{"large":true}');
		console.log("3s continuous autosave passed",editable);
		const size = await drop("preview.json",360);
		assert.ok(size > 200 * 1024 * 1024);
		await page.locator(".json-editor-file-item.active").getByText("preview.json",{exact:true}).waitFor({timeout:120000});
		await upload();
		const preview = (await list()).find(f=>f.name==="preview.json");
		await firstBlock.waitFor();
		await noPaging();
		await viewport.evaluate(el=>el.scrollTop=el.scrollHeight);
		const lastBlock = viewport.locator('[data-index="359"] .cm-content');
		await lastBlock.waitFor({timeout:60000});
		const lastPath = "/jsonEditor/large/"+preview.id+"/chunks/359";
		await autoSave(lastBlock,'{"last":true}',lastPath,3000);
		assert.equal((await (await request(base+lastPath)).json()).result.text,'{"last":true}');
		console.log("Over 200 MiB last block edit passed",size);
	}
	if (remote) {
		// Exercise actual IndexedDB cloning and OPFS reads. Only the picker and permission decision are simulated.
		await page.addInitScript(()=>{
			window.showOpenFilePicker = async () => {
				const root = await navigator.storage.getDirectory();
				const handle = await root.getFileHandle("readonly.json",{create:true});
				const stream = await handle.createWritable();
				await stream.write('{"value":"original"}');
				await stream.close();
				return [handle];
			};
			FileSystemFileHandle.prototype.requestPermission = async ({mode}) => mode==="readwrite" && !window.writeAllowed ? "denied" : "granted";
			FileSystemFileHandle.prototype.queryPermission = async ({mode}) => mode==="readwrite" && !window.writeAllowed ? "prompt" : "granted";
		});
		await page.reload();
		await page.locator(".json-editor-file-panel").getByRole("button",{name:/导.*入/}).click();
		await item("readonly.json").waitFor();
		await content.filter({hasText:"original"}).waitFor();
		await editLocal('{"value":"readonly-draft"}');
		const save = page.getByRole("button",{name:/^保\s*存$/});
		const confirmWrite = async () => {
			await save.click();
			await page.locator(".ant-modal-confirm-title").filter({hasText:"确认覆盖原文件？"}).waitFor();
			await page.getByRole("button",{name:"确认保存"}).click();
			await page.locator(".ant-modal-confirm-title").waitFor({state:"hidden"});
		};
		await confirmWrite();
		await save.waitFor({state:"hidden"});
		await noSave();
		await status("未保存");
		assert.deepEqual(await exportLocal(),{value:"readonly-draft"});
		await item("small.json").click();
		await content.filter({hasText:"xxxxxxxxxx"}).waitFor();
		const state = await page.evaluate(async ()=>{
			const root = await navigator.storage.getDirectory();
			const source = await (await root.getFileHandle("readonly.json")).getFile();
			const {name} = (await indexedDB.databases()).find(db=>db.name.endsWith("json-local-files"));
			const db = await new Promise((resolve,reject)=>{
				const request = indexedDB.open(name);
				request.onsuccess = ()=>resolve(request.result);
				request.onerror = ()=>reject(request.error);
			});
			try {
				const entries = await Promise.all([...db.objectStoreNames].map(store=>new Promise((resolve,reject)=>{
					const request = db.transaction(store).objectStore(store).getAll();
					request.onsuccess = ()=>resolve([store,request.result]);
					request.onerror = ()=>reject(request.error);
				})));
				return {text:await source.text(),stores:Object.fromEntries(entries)};
			} finally { db.close(); }
		});
		assert.equal(state.text,'{"value":"original"}');
		assert.equal(state.stores.files.length,1);
		assert.equal(state.stores.files[0].name,"readonly.json");
		assert.doesNotMatch(JSON.stringify(state.stores),/readonly-draft|"undo"/);
		assert.equal(state.stores.parts?.length ?? 0,0);
		await page.reload();
		await item("readonly.json").click();
		await content.filter({hasText:"original"}).waitFor();
		await page.evaluate(()=>{window.writeAllowed=true;});
		await editLocal('{"value":"saved"}');
		await confirmWrite();
		await status("已保存");
		const saved = await page.evaluate(async ()=>{
			const root = await navigator.storage.getDirectory();
			const handle = await root.getFileHandle("readonly.json");
			return (await handle.getFile()).text();
		});
		assert.deepEqual(JSON.parse(saved),{value:"saved"});
		console.log("Handle permission denial, export, draft disposal and explicit save passed");
	}
	await drop("menu-active.json",0);
	await item("menu-active.json").getByRole("img",{name:"临时文件",exact:true}).waitFor();
	await editLocal('{"fromMenu":true}');
	await menuUpload("menu-active.json");
	const uploaded=(await list()).filter(f=>f.name==="menu-active.json");
	assert.equal(uploaded.length,1);
	const uploadedText=(await (await request(base+"/jsonEditor/files/"+uploaded[0].id)).json()).result.json_text;
	assert.deepEqual(JSON.parse(uploadedText),{fromMenu:true});
	console.log("Active and inactive memory file menu uploads passed");
	console.log("Large JSON UI passed");
	}
} catch(e) {
	console.error((await page?.locator("body").innerText())?.slice(0,420),await page?.locator("button:visible").allTextContents());
	throw e;
} finally { await browser?.close(); service.kill(); await rm(dir,{recursive:true,force:true}); }
