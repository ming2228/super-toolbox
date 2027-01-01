// Run from project root after packaging, with playwright-core available.
import {createRequire} from "node:module";
import {mkdtemp,cp,rm} from "node:fs/promises";
import {join,resolve} from "node:path";
import {randomUUID} from "node:crypto";
import assert from "node:assert/strict";
import {startStandalone} from "../rust-server/tests/standalone.mjs";
const {chromium}=createRequire(import.meta.url)("playwright-core");
const dir=await mkdtemp(resolve("rust-server/target/pipeline-ui-"));
const password=randomUUID();
const packaged=resolve("rust-server/target/package");
const {service,base,request}=await startStandalone(dir,{password,env:{...process.env,SUPER_TOOLBOX_TEST_BIN:join(packaged,"super-toolbox-server")}});
async function seedOrders(){
	const id=randomUUID(), size=400*1024*1024;
	const url=base+"/jsonEditor/large/"+id;
	const send=async (path,method,data)=>{
		const result=await (await request(url+path,{method,headers:{"content-type":"application/json"},body:JSON.stringify(data)})).json();
		assert.equal(result.code,200,result.message);
	};
	let bytes=1;
	for(let i=0;i<500;i++){
		const rows=[];
		for(let j=0;j<1000;j++){
			const n=i*1000+j;
			const head='{"id":'+(1000000+n)+',"price":1400,"quantity":1,"dish_name":"tea","note":"';
			const row=head.padEnd((n<69601?838:839)-3,"x")+'"}';
			bytes+=row.length+1;
			rows.push(row);
		}
		await send("/chunks/"+i,"PUT",{text:rows.join(",")});
	}
	assert.equal(bytes,size);
	await send("/finish","POST",{name:"timing.json",parts:500,bytes,array:true,object:false});
	console.log("Seeded 500000 synthetic orders, 400 MiB, 500 cloud chunks");
}
async function seedReplay(){
	const url=base+"/jsonEditor/large/"+randomUUID();
	const send=async(path,method,data)=>{
		const result=await (await request(url+path,{method,headers:{"content-type":"application/json"},body:JSON.stringify(data)})).json();
		assert.equal(result.code,200,result.message);
	};
	let bytes=1;
	for(let i=0;i<12;i++){
		const row={n:i===0?"bad":i<4?i:0,value:i===2?[7]:i,pad:"x".repeat(900000)};
		const text=JSON.stringify(row);
		bytes+=text.length+1;
		await send("/chunks/"+i,"PUT",{text});
	}
	await send("/finish","POST",{name:"replay.json",parts:12,bytes,array:true,object:false});
}
let browser,page;
try {
	await cp(process.env.TEST_DIST || join(packaged,"web"),join(dir,"web"),{recursive:true});
	if(process.env.TEST_TIMING) await seedOrders();
	if(process.env.TEST_AST_REPLAY) await seedReplay();
	const remote=!!process.env.TEST_REMOTE_WEB;
	const origin=remote ? base.replace("127.0.0.1","toolbox.test") : base;
	browser=await chromium.launch({channel:"chrome",headless:true,args:["--no-proxy-server","--unsafely-treat-insecure-origin-as-secure="+origin,"--host-resolver-rules=MAP toolbox.test 127.0.0.1"]});
	page=await browser.newPage({viewport:{width:1440,height:900}});
	page.setDefaultTimeout(18000);
	const calls=[];
	page.on("request",r=>{if(r.url().includes("/jsonEditor/")) calls.push(new URL(r.url()).pathname);});
	page.on("pageerror",e=>console.error(e.message.slice(0,160)));
	await page.goto(origin+"/json-editor");
	await page.locator("#username").fill("root");
	if(await page.locator("#server").isVisible()) await page.locator("#server").fill(origin);
	await page.locator('input[type="password"]').fill(password);
	await page.locator('button[type="submit"]').click();
	await page.getByText("JSON 编辑器",{exact:true}).first().click();
	const panel=page.locator(".json-editor-file-panel");
	await panel.waitFor();
	const drop=async(name,large=false,fixture)=>panel.evaluate((target,{name,large,fixture})=>{
		const dataTransfer=new DataTransfer();
		const data=fixture ? [JSON.stringify(fixture)] : large ? ['[{"id":2,"pad":"',"x".repeat(11*1024*1024),'"},{"id":1}]'] : ['[{"id":2},{"id":1},{"id":3}]'];
		dataTransfer.items.add(new File(data,name,{type:"application/json"}));
		target.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
	},{name,large,fixture});
	const dialog=page.locator(".ant-modal:visible");
	const code=async text=>{
		await dialog.locator(".json-script-code .cm-content").click();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.insertText(text);
	};
	const open=async()=>{
		await page.locator('button[title="脚本转换与过滤"]:visible').first().click();
		await dialog.getByText(process.env.TEST_BASELINE?"过滤、排序与转换":"过滤、排序、转换").waitFor();
		if (!process.env.TEST_BASELINE) assert.equal(await dialog.getByText(/整篇脚本/).count(),0);
	};
	const preview=dialog.locator(".json-script-viewer .cm-content");
	const formatted=async expected=>{
		assert.equal(await preview.getAttribute("contenteditable"),"false");
		assert.equal((await preview.locator(".cm-line").allTextContents()).join("\n"),JSON.stringify(expected,null,2));
		assert(await preview.locator(".cm-line span").count()>0);
	};
	// Short runs can finish between Playwright polls. Observe the rendered timer.
	const observeTimer=async()=>dialog.evaluate(modal=>{
		const observer=new MutationObserver(()=>{
			const label=modal.textContent.match(/数据处理中 · \d+\.\d秒/);
			if(label) {
				window.lastTimer=label[0];
				observer.disconnect();
			}
		});
		window.lastTimer="";
		observer.observe(modal,{subtree:true,childList:true,characterData:true});
	});
	const checkTimer=async action=>assert(await page.evaluate(()=>window.lastTimer),action+" 未显示运行计时");
	const run=async expected=>{
		await dialog.getByText("运行预览",{exact:true}).click();
		await dialog.getByText(/只读预览/).waitFor();
		await formatted(expected);
	};
	const confirm=page.locator(".ant-popconfirm:visible").filter({hasText:"确认覆盖当前文档吗？"});
	const ask=async large=>{
		const button=dialog.getByText("应用到当前文档",{exact:true});
		await button.hover();
		const tip=page.getByRole("tooltip").filter({hasText:"将脚本运行结果覆盖当前json文档"});
		await tip.waitFor();
		await button.click();
		await confirm.waitFor();
		await tip.waitFor({state:"hidden"});
		assert.equal((await confirm.innerText()).includes("内存不足"),large);
		if(large) assert((await confirm.innerText()).includes("建议优先选择「应用到新文档」"));
		assert(!await dialog.getByText(/数据处理中 ·/).isVisible());
	};
	const apply=async(large=false)=>{
		if(process.env.TEST_BASELINE) await dialog.getByText("应用到当前文档").click();
		else {
			const first=calls.length;
			await ask(large);
			await confirm.locator(".ant-btn-default").click();
			await confirm.waitFor({state:"hidden"});
			assert(await dialog.getByText(/预览耗时/).isVisible());
			assert(!calls.slice(first).some(path=>/\/(preview|preferences|finish)$/.test(path)));
			await ask(large);
			await page.evaluate(()=>{
				const stream=Blob.prototype.stream;
				Blob.prototype.stream=function(){
					Blob.prototype.stream=stream;
					throw Error("simulate unavailable snapshot");
				};
			});
			await confirm.locator(".ant-btn-primary").click();
			await dialog.getByText(/无法保存修改历史，已取消覆盖/).waitFor();
			assert(!calls.slice(first).some(path=>/\/(finish|preferences)$/.test(path)));
			if(large) assert(await page.locator(".continuous-toolbar").isVisible());
			else await check([{id:2},{id:1},{id:3}]);
			await ask(large);
			await observeTimer();
			await confirm.locator(".ant-btn-primary").click();
		}
		await dialog.waitFor({state:"hidden"});
		if(!process.env.TEST_BASELINE) await checkTimer("应用到当前文档");
	};
	const check=async expected=>{
		await page.waitForFunction(want=>{
			const lines=document.querySelectorAll(".json-editor-panel .cm-content .cm-line");
			try{return JSON.stringify(JSON.parse([...lines].map(l=>l.textContent).join("")))===want;}catch{return false;}
		},JSON.stringify(expected));
	};
	const riskModal=page.locator(".ant-modal:visible").filter({hasText:"全文执行可能"});
	if (
		process.env.TEST_LARGE_CELLS ||
		process.env.TEST_INLINE_CONFLICT ||
		process.env.TEST_RECOVERY ||
		process.env.TEST_UPLOAD_RACE ||
		process.env.TEST_RACE ||
		process.env.TEST_CELLS ||
		process.env.TEST_METRICS
	) {
		await drop("review.json");
		await check([{id: 2}, {id: 1}, {id: 3}]);
		await page.getByRole("button", {name: "上传云端"}).last().click();
		await page.locator(".json-editor-file-item.active").getByRole("img", {name: "云端文件", exact: true}).waitFor();
		await page.waitForTimeout(600);
		const list = async () => (await (await request(base + "/jsonEditor/files")).json()).result;
		const file = (await list())[0];
		const read = async () => (await (await request(base + "/jsonEditor/files/" + file.id)).json()).result.json_text;
		const editor = page.locator(".json-editor-panel .cm-content").first();
		const edit = async (text) => {
			await editor.focus();
			await page.keyboard.press("ControlOrMeta+a");
			await page.keyboard.insertText(text);
		};
		const state = async () =>
			page.evaluate(() => [
				document.querySelector('[data-testid="json-save-status"]')?.innerText,
				!window.dispatchEvent(new Event("beforeunload", {cancelable: true}))
			]);

		if (process.env.TEST_INLINE_CONFLICT) {
			const url = base + "/jsonEditor/files/" + file.id;
			for (const method of ["PUT", "DELETE"]) {
				const response = await request(url, {
					method,
					headers: {"content-type": "application/json"},
					body: method === "PUT" ? JSON.stringify({json_text: '["REMOTE"]', ack: true}) : undefined
				});
				assert.equal((await response.json()).code, 200);
				await edit('["LOCAL"]');
				await dialog.getByText("云端文件已变更").waitFor();
				await dialog.getByText("保留草稿").click();
				await dialog.waitFor({state: "hidden"});
				await page.getByText("重试保存", {exact: true}).click();
				await dialog.getByText("确认放弃并重新打开").click();
				await dialog.waitFor({state: "hidden"});
				if (method === "PUT") await check(["REMOTE"]);
				else await panel.getByText(file.name, {exact: true}).waitFor({state: "hidden"});
			}
		} else if (process.env.TEST_UPLOAD_RACE) {
			const item=name=>panel.locator(".json-editor-file-item").filter({hasText:name});
			const active=panel.locator(".json-editor-file-item.active");
			const cloud=name=>item(name).getByRole("img",{name:"云端文件",exact:true});
			const pause=async pattern=>{
				const gate=Promise.withResolvers();
				const started=page.waitForRequest(pattern);
				await page.route(pattern,async route=>{
					await gate.promise;
					await route.continue();
				},{times:1});
				return {started,release:()=>gate.resolve()};
			};
			// Finish an older GET only after the local source has been uploaded.
			await drop("selected.json",false,["selected"]);
			await check(["selected"]);
			const delayed=await pause("**/jsonEditor/files/"+file.id+"?*");
			try {
				await item(file.name).click();
				await delayed.started;
				await page.getByRole("button",{name:"上传云端"}).last().click();
				await cloud("selected.json").waitFor();
			} finally {delayed.release();}
			await page.waitForTimeout(650);
			assert.match(await active.innerText(),/selected\.json/);
			await check(["selected"]);
			const selected=(await list()).find(f=>f.name==="selected.json");
			const activeId=async()=>(await (await request(base+"/jsonEditor/active")).json()).result.activeFileId;
			assert.equal(await activeId(),selected.id);

			// The inactive upload target is also the pending selection. Its
			// activation is blocked in flush() while the previous edit saves.
			await drop("inactive.json",false,["inactive"]);
			await check(["inactive"]);
			await item("selected.json").click();
			await check(["selected"]);
			const saving=await pause("**/jsonEditor/files/"+selected.id);
			try {
				await edit('["kept"]');
				await item("inactive.json").click();
				await saving.started;
				await item("inactive.json").getByRole("button").click();
				await page.locator(".ant-dropdown:visible").getByText("上传云端",{exact:true}).click();
				await cloud("inactive.json").waitFor();
			} finally {saving.release();}
			await page.waitForTimeout(650);
			assert.match(await active.innerText(),/selected\.json/);
			await check(["kept"]);
			assert.equal(await activeId(),selected.id);
			const stored=await (await request(base+"/jsonEditor/files/"+selected.id)).json();
			assert.deepEqual(JSON.parse(stored.result.json_text),["kept"]);
			console.log("Upload invalidates delayed selection GET and flush");
		} else if (process.env.TEST_RACE) {
			for (let name of ["B", "C"]) {
				const resp = await (
					await request(base + "/jsonEditor/files", {
						method: "POST",
						headers: {"content-type": "application/json"},
						body: JSON.stringify({
							id: randomUUID(),
							name: name + ".json",
							json_text: JSON.stringify([name]),
							ack: true
						})
					})
				).json();
				assert.equal(resp.code, 200);
			}
			await page.reload();
			await panel.waitFor();
			await panel.getByText("C.json", {exact: true}).waitFor();
			const items = panel.locator(".json-editor-file-item");
			const active = items.filter({has: page.locator("text=review.json")});
			await active.click();
			await check([{id: 2}, {id: 1}, {id: 3}]);
			const [b, c] = (await list()).filter((x) => x.id !== file.id);
			console.log("order", await items.allInnerTexts(), b.name, c.name);
			const gate = Promise.withResolvers(),
				hit = Promise.withResolvers();
			await page.route(
				"**/jsonEditor/files/" + b.id + "?*",
				async (route) => {
					hit.resolve();
					await gate.promise;
					await route.continue();
				},
				{times: 1}
			);
			try {
				await active.getByRole("button").click();
				await page.locator(".ant-dropdown:visible").getByText("删除", {exact: true}).click();
				await page.locator(".ant-modal-confirm:visible button").last().click();
				await Promise.race([hit.promise, page.waitForTimeout(5000).then(() => assert.fail("未触发回退请求"))]);
				await items.filter({hasText: c.name}).click({timeout: 3000});
				await check([c.name[0]]);
				await edit('["New content"]');
				console.log("typed", await state());
			} finally {
				gate.resolve();
			}
			await page.waitForTimeout(1800);
			assert((await items.filter({hasText: c.name}).getAttribute("class")).includes("active"));
			assert.deepEqual(
				JSON.parse((await (await request(base + "/jsonEditor/files/" + c.id)).json()).result.json_text),
				["New content"]
			);
		} else if (process.env.TEST_CELLS) {
			await edit('[{"name":"AlphaWord"},{"name":"BravoWord"}]');
			await page.waitForTimeout(1200);
			let prompts = 0;
			page.on("dialog", async (d) => {
				prompts++;
				await d.accept();
			});
			for (const mode of ["表格视图", "树形视图"]) {
				const root = page.locator(".json-editor-container");
				await root.getByText(mode, {exact: true}).click();
				await page.waitForTimeout(350);
				const el = root.getByText("AlphaWord", {exact: false}).last();
				if (!(await el.count())) await root.locator(".jse-json-node .jse-expand").first().click();
				for (const cancel of [true, false]) {
					await el.dblclick({timeout: 4000});
					await page.keyboard.press("ControlOrMeta+a");
					await page.keyboard.insertText("ChangedName");
					await page.waitForTimeout(1000);
					assert.deepEqual(await state(), ["编辑中", true]);
					if (cancel) {
						await page.keyboard.press("Escape");
						await page.waitForTimeout(300);
						assert.deepEqual(await state(), ["已保存", false]);
					}
				}
				await page.reload();
				await panel.waitFor();
				await page.waitForTimeout(1000);
				assert.equal(JSON.parse(await read())[0].name, "AlphaWord");
			}
			assert.equal(prompts, 2);
		} else {
			await panel.evaluate((target) => {
				const dataTransfer = new DataTransfer();
				const rows = Array(12000).fill(JSON.stringify({id: "needle", text: "x".repeat(940)}));
				dataTransfer.items.add(new File(["[" + rows.join(",") + "]"], "large.json", {type: "application/json"}));
				target.dispatchEvent(new DragEvent("drop", {dataTransfer, bubbles: true}));
			});
			const first = page.locator('.continuous-json [data-index="0"]');
			const cm = first.locator(".cm-content");
			await cm.waitFor();
			await page.getByRole("button", {name: "上传云端"}).last().click();
			await panel
				.locator(".json-editor-file-item.active")
				.getByRole("img", {name: "云端文件", exact: true})
				.waitFor();
			await cm.waitFor();
			await cm.focus();
			await page.keyboard.press("ControlOrMeta+Home");
			if (process.env.TEST_LARGE_CELLS) {
				const big = (await list()).find((x) => x.name === "large.json");
				const url = base + "/jsonEditor/large/" + big.id + "/chunks/0";
				const toolbar = page.locator(".continuous-toolbar");
				for (const mode of ["表格视图", "树形视图"]) {
					await toolbar.getByText(mode).click();
					await page.waitForTimeout(450);
					const cell = first.getByText(/needle/).first();
					if (!(await cell.count())) await first.locator(".jse-json-node .jse-expand").first().click();
					await cell.dblclick();
					await page.keyboard.press("ControlOrMeta+a");
					await page.keyboard.insertText("NewValue");
					await page.waitForTimeout(1000);
					assert.deepEqual(await state(), ["编辑中", true]);
					if (mode === "表格视图") {
						await page.keyboard.press("Escape");
						await page.waitForTimeout(400);
						assert.deepEqual(await state(), ["已保存", false]);
					} else {
						const saved = page.waitForResponse(
							(r) => r.url().endsWith("/chunks/0") && r.request().method() === "PUT"
						);
						await page.keyboard.press("ControlOrMeta+s");
						await saved;
						assert((await (await request(url)).json()).result.text.includes("NewValue"));
					}
				}
				await toolbar.getByText("文本视图").click();
				await cm.waitFor();
				assert.equal(
					(await (await request(base + "/jsonEditor/files/" + big.id, {method: "DELETE"})).json()).code,
					200
				);
				await cm.focus();
				await page.keyboard.press("ControlOrMeta+Home");
				await page.keyboard.insertText('{"id":"LOCAL"},');
				await dialog.getByText("放弃草稿", {exact: true}).click();
				await dialog.getByText("确认放弃并重新打开").click();
				await panel.getByText("large.json", {exact: true}).waitFor({state: "hidden"});
				await panel.getByText("review.json", {exact: true}).click();
				await check([{id: 2}, {id: 1}, {id: 3}]);
			} else if (process.env.TEST_RECOVERY) {
				const big = (await list()).find((x) => x.name === "large.json");
				const url = base + "/jsonEditor/large/" + big.id + "/chunks/0";
				const chunk = (await (await request(url)).json()).result;
				const update = await (
					await request(url, {
						method: "PUT",
						headers: {"content-type": "application/json"},
						body: JSON.stringify({revision: chunk.revision, text: chunk.text.replace("needle", "REMOTELY")})
					})
				).json();
				assert.equal(update.code, 200);
				await page.keyboard.insertText('{"id":"LOCAL"},');
				await dialog.getByText("云端文件已变更").waitFor();
				await dialog.getByText("保留草稿").click();
				await dialog.waitFor({state: "hidden"});
				assert.equal((await state())[1], true);
				await page.locator(".continuous-toolbar").getByTitle("导出完整文件").click();
				for (const button of ["导出完整副本", "导出修改片段"]) {
					const download = page.waitForEvent("download");
					await dialog.getByText(button).click();
					const result = JSON.parse(
						await (await import("node:fs/promises")).readFile(await (await download).path(), "utf8")
					);
					assert.equal(Array.isArray(result), button === "导出完整副本");
					if (Array.isArray(result)) {
						assert.equal(result.length, 12001);
						assert.equal(result[0].id, "LOCAL");
						assert.equal(result[1].id, "needle");
					} else {
						assert.equal(result.revision, chunk.revision);
						assert.equal(JSON.parse(result.changes[0].text)[0].id, "LOCAL");
					}
				}
				await dialog.getByText("放弃草稿", {exact: true}).click();
				await dialog.getByText("确认放弃并重新打开").click();
				await dialog.waitFor({state: "hidden"});
				await cm
					.getByText(/REMOTELY/)
					.first()
					.waitFor();
				await panel.getByText("review.json", {exact: true}).click();
				await check([{id: 2}, {id: 1}, {id: 3}]);
			} else {
				await page.keyboard.insertText('{"id":"LOCAL"},');
				await page.waitForTimeout(3100);
				await open();
				await code("return item.id === 'LOCAL'");
				const gate = Promise.withResolvers();
				await page.route("**/metrics", async (r) => {
					await gate.promise;
					await r.continue().catch(() => {});
				});
				try {
					const started = page.waitForRequest("**/metrics");
					await dialog.getByText("运行预览", {exact: true}).click();
					await started;
					await dialog.getByText("停止", {exact: true}).click();
					await dialog.getByText("运行预览", {exact: true}).waitFor({timeout: 1200});
				} finally {
					gate.resolve();
				}
			}
		}
		console.log("JSON editor regression passed");
	} else if (process.env.TEST_DUPLICATE) {
		await panel.evaluate((target) => {
			const dataTransfer = new DataTransfer();
			dataTransfer.items.add(new File(['[{"a":1,"a":2}]'], "duplicate.json", {type: "application/json"}));
			target.dispatchEvent(new DragEvent("drop", {dataTransfer, bubbles: true}));
		});
		await check([{a: 2}]);
		await open();
		await dialog.getByText("3 转换").click();
		await code("return item.a");
		await dialog.getByText("运行预览", {exact: true}).click();
		await page
			.getByText(/存在重复字段名/)
			.first()
			.waitFor();
		console.log("duplicate rejected");
	} else if(process.env.TEST_CORRECTNESS) {
		// All destructive actions target the disposable service started by this fixture.
		await drop("cloud.json");
		await check([{id:2},{id:1},{id:3}]);
		await page.getByRole("button",{name:"上传云端"}).last().click();
		await panel.locator(".json-editor-file-item.active").getByRole("img",{name:"云端文件"}).waitFor();
		const [cloud]=(await (await request(base+"/jsonEditor/files")).json()).result;
		const read=async()=> (await (await request(base+"/jsonEditor/files/"+cloud.id+"?version=1")).json()).result;
		const guarded=()=>page.evaluate(()=>!window.dispatchEvent(new Event("beforeunload",{cancelable:true})));
		const editor=page.locator(".json-editor-panel .cm-content").first();
		await editor.focus();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.insertText('[{"id":77}]');
		assert(await guarded(),"the first input must be protected even before the debounced change");
		await page.waitForFunction(()=>document.querySelector('[data-testid="json-save-status"]')?.textContent==="已保存");
		assert.deepEqual(JSON.parse((await read()).json_text),[{id:77}]);
		assert(!await guarded());
		console.log("Immediate input protection and cloud readback passed");

		await drop("temporary.json",false,[{a:1}]);
		await check([{a:1}]);
		await page.getByRole("button",{name:"当前用户 root"}).click();
		await page.locator(".ant-dropdown:visible").getByText("退出登录").click();
		await page.locator(".ant-modal-confirm:visible").getByText("退出登录",{exact:true}).click();
		const warning=page.getByText(/JSON 编辑器有临时文档/).first();
		await warning.waitFor();
		// Hover pauses the notification timer. Leave the message before opening the file menu.
		await page.mouse.move(8,8);
		await warning.waitFor({state:"hidden"});
		await page.locator(".ant-modal-confirm:visible").waitFor({state:"hidden"});
		console.log("Temporary document blocked logout");

		// A second client replaces the inactive inline file with a chunked one.
		const upload=base+"/jsonEditor/large/"+randomUUID();
		const send=async(path,method,data)=>{
			const packet=await (await request(upload+path,{method,headers:{"content-type":"application/json"},body:JSON.stringify(data)})).json();
			assert.equal(packet.code,200,packet.message);
		};
		const pad="a".repeat(1024*1024);
		const rows=Array.from({length:9},(_,i)=>JSON.stringify({i,pad}));
		for(const [i,text] of rows.entries()) await send("/chunks/"+i,"PUT",{text});
		await send("/finish","POST",{name:cloud.name,replace:cloud.id,expectedTextVersion:(await read()).textVersion,
			parts:rows.length,array:true,object:false,bytes:rows.reduce((sum,row)=>sum+row.length+1,1),inline:false});
		const item=panel.locator(".json-editor-file-item").filter({hasText:"cloud.json"});
		await item.getByRole("button").click();
		const [download]=await Promise.all([
			page.waitForEvent("download"),
			page.locator(".ant-dropdown:visible").getByText("导出",{exact:true}).click()
		]);
		const {readFile}=await import("node:fs/promises");
		const actual=JSON.parse(await readFile(await download.path(),"utf8"));
		assert.equal(actual.length,rows.length);
		for(const [i,row] of actual.entries()) assert(row.i===i && row.pad===pad);
		console.log("Temporary account guard and full export after remote replacement passed");

		await page.route("**/jsonEditor/files",route=>route.request().method()==="DELETE" ?
			route.fulfill({json:{success:false,code:500,message:"模拟清空失败"}}) : route.continue());
		await panel.getByText("清空全部").click();
		await page.locator(".ant-modal-confirm:visible button").last().click();
		await page.getByText(/已移除 1 个本地记录/).first().waitFor();
		assert.equal(await panel.locator(".json-editor-file-item").count(),1);
		await item.click();
		await page.locator(".continuous-toolbar").waitFor();
		console.log("Partial clear retained only the surviving cloud file");
	} else if(process.env.TEST_PARTIAL_SELECTION) {
		await panel.evaluate(target=>{
			const transfer=new DataTransfer();
			const rows=Array(12000).fill('"'+ "x".repeat(940)+'"');
			transfer.items.add(new File(['["aaaa",',rows.join(","),"]"],"selection.json",{type:"application/json"}));
			target.dispatchEvent(new DragEvent("drop",{dataTransfer:transfer,bubbles:true}));
		});
		const first=page.locator('.continuous-json [data-index="0"] .cm-content');
		await first.focus();
		await page.keyboard.press("ControlOrMeta+Home");
		const prefix=(await first.locator(".cm-line").first().innerText()).indexOf("aaaa");
		assert.ok(prefix>=0);
		for(let i=0;i<prefix;i++) await page.keyboard.press("ArrowRight");
		await page.keyboard.press("Shift+ArrowRight");
		await page.keyboard.press("ControlOrMeta+f");
		const search=page.locator(".continuous-search");
		const input=search.getByLabel("查找内容");
		await input.waitFor();
		assert.equal(await input.inputValue(),"a");
		await input.fill("aa");
		await search.getByLabel("替换为").fill("X");
		await search.getByText("下一个",{exact:true}).click();
		await search.getByText("替换",{exact:true}).click();
		await first.filter({hasText:"aaX"}).waitFor();
		assert.equal(await first.filter({hasText:"aXa"}).count(),0);
		console.log("Partial selection keeps replacement aligned with highlights");
	} else if(process.env.TEST_LAYOUT_HISTORY) {
		await panel.evaluate(target=>{
			const transfer=new DataTransfer();
			const rows=Array(12000).fill(JSON.stringify({id:"needle",text:"x".repeat(940)}));
			transfer.items.add(new File(["[",rows.join(","),"]"],"layout.json",{type:"application/json"}));
			target.dispatchEvent(new DragEvent("drop",{dataTransfer:transfer,bubbles:true}));
		});
		const first=page.locator('.continuous-json [data-index="0"]');
		const cm=first.locator('.cm-content');
		const bar=page.locator(".continuous-toolbar");
		await cm.waitFor();
		await bar.getByTitle("全文查找").click();
		await page.getByPlaceholder("查找内容").fill("needle");
		const marks=first.locator(".json-global-hit");
		await marks.first().waitFor();
		await cm.focus();
		await page.keyboard.press("ControlOrMeta+Home");
		await page.keyboard.insertText('{"id":"inserted"},');
		await page.locator(".continuous-search").getByText("全部",{exact:true}).click();
		await page.locator(".continuous-search output").filter({hasText:/12,?000/}).waitFor();
		await marks.first().waitFor();
		await page.getByRole("button",{name:"关闭查找"}).click();
		for(const indent of ["0","4"]) {
			const input=bar.locator(".json-format-group input");
			await input.fill(indent);
			await input.press("Tab");
			const old=await cm.elementHandle();
			await bar.locator(".json-format-group button.ant-btn").click();
			await page.waitForFunction(el=>!el.isConnected,old);
			await cm.filter({hasText:"inserted"}).waitFor();
			await bar.locator(".jse-undo").click();
			await cm.filter({hasText:"inserted"}).waitFor({state:"detached"});
			await bar.locator(".jse-redo").click();
			await cm.filter({hasText:"inserted"}).waitFor();
		}
		console.log("Search highlights and undo/redo after compacting and formatting passed");
	} else if(process.env.TEST_DIAGNOSIS_MESSAGE) {
		for(const [index,action] of ["应用到新文档","应用到当前文档","应用到新文档"].entries()) {
			await drop("diagnosis-"+index+".json");
			await check([{id:2},{id:1},{id:3}]);
			await open();
			await code("return item.id > 1");
			await run([{id:2},{id:3}]);
			await dialog.getByText(action,{exact:true}).click();
			if(index===1) await confirm.locator(".ant-btn-primary").click();
			const link=page.locator(".ant-message-notice").getByText("查看诊断",{exact:true});
			await link.waitFor();
			if(index===2) {
				const start=Date.now();
				await link.waitFor({state:"hidden",timeout:9000});
				assert(Date.now()-start>6000);
			} else {
				await link.click();
				await link.waitFor({state:"hidden",timeout:1500});
				await dialog.locator(".ant-modal-confirm-title").filter({hasText:"AST 执行诊断"}).waitFor();
				await dialog.locator(".ant-modal-confirm-btns .ant-btn-primary").click();
				await dialog.waitFor({state:"hidden"});
			}
			console.log(action,index===2?"auto dismissed":"opened diagnosis and dismissed");
		}
	} else if(process.env.TEST_RAW_REGEX) {
		await panel.evaluate(target=>{
			const dataTransfer=new DataTransfer();
			// Place the digit in the next raw UTF-8 range.
			const data=['"hi-hi-',"x".repeat(1024*1024-12),"ab123","x".repeat(10*1024*1024),'"'];
			dataTransfer.items.add(new File(data,"raw.json",{type:"application/json"}));
			target.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
		});
		await page.locator(".continuous-raw-text").first().waitFor();
		await page.keyboard.press("ControlOrMeta+f");
		const search=page.locator(".continuous-search");
		const raw=page.locator(".continuous-raw-text").first();
		await search.getByLabel("查找内容").fill("hi");
		await search.getByText("全部",{exact:true}).click();
		await search.getByText("共 2 处",{exact:true}).waitFor();
		await raw.locator(".json-global-hit").nth(1).waitFor();
		assert.deepEqual(await raw.locator(".json-global-hit").allTextContents(),["hi","hi"]);
		await search.getByText("下一个",{exact:true}).click();
		await raw.locator("mark").waitFor();
		assert.equal(await raw.locator("mark").textContent(),"hi");
		assert.equal(await raw.locator(".json-global-hit").count(),1);
		await search.getByText("正则表达式").click();
		for(const [pattern,total] of [["ab[0-9]{3}",1],["ab$",0],["^123",0]]) {
			await search.getByLabel("查找内容").fill(pattern);
			await search.getByText("全部",{exact:true}).click();
			await search.getByText("共 "+total+" 处",{exact:true}).waitFor();
			if(total) {
				await raw.locator(".json-global-hit").waitFor();
				assert.equal(await raw.locator(".json-global-hit").textContent(),"ab");
			} else await raw.locator(".json-global-hit").waitFor({state:"detached"});
		}
		await search.getByLabel("查找内容").fill("ab.*");
		await search.getByText("此正则仅在分段内匹配").waitFor();
		await search.getByLabel("关闭查找").click();
		await raw.locator(".json-global-hit,mark").waitFor({state:"detached"});
		console.log("Raw regex boundary checks passed");
	} else if(process.env.TEST_SELECTION_SEARCH) {
		await drop("selection.json",false,[{name:"alpha",desc:"beta"}]);
		const editor=page.locator(".json-editor-container");
		async function checkSearch(root) {
			const content=root.locator(".cm-content");
			const find=root.locator(".cm-search [main-field]");
			const replace=root.locator(".cm-search input[name=replace]");
			async function select(word,shortcut) {
				const token=content.getByText(word,{exact:false}).first();
				await token.dblclick();
				assert.equal(await page.evaluate(()=>getSelection().toString()),word);
				await page.keyboard.press(shortcut);
				await find.waitFor();
				assert.equal(await find.inputValue(),word);
				assert(await find.evaluate(el=>el===document.activeElement && el.selectionStart===0 && el.selectionEnd===el.value.length));
			}
			await select("alpha","ControlOrMeta+f");
			await replace.fill("unchanged");
			await select("beta","ControlOrMeta+h");
			assert.equal(await replace.inputValue(),"unchanged");
			await content.click();
			await page.keyboard.press("ControlOrMeta+f");
			assert.equal(await find.inputValue(),"beta");
			await find.press("Escape");
			await find.waitFor({state:"hidden"});
		}
		await checkSearch(editor);
		console.log("Small JSON search prefill passed");
		await open();
		await code("return item.alpha + item.beta");
		await checkSearch(dialog.locator(".json-script-code"));
		console.log("Script search prefill passed");
	} else if(process.env.TEST_SCRIPT_HISTORY) {
		await drop("history.json");
		await check([{id:2},{id:1},{id:3}]);
		await open();
		const editor=dialog.locator(".json-script-code .cm-content");
		const content=()=>editor.locator(".cm-line").allTextContents().then(lines=>lines.join("\n"));
		const waitCode=async value=>{
			await page.waitForFunction(value=>[...document.querySelectorAll(".json-script-code .cm-content .cm-line")].map(line=>line.textContent).join("\n")===value,value);
		};
		const language=async name=>{
			await dialog.locator(".ant-select").first().click();
			await page.locator(".ant-select-dropdown:visible").getByText(name,{exact:true}).click();
		};
		const undo=()=>page.keyboard.press("ControlOrMeta+z");
		const redo=()=>page.keyboard.press("ControlOrMeta+Shift+z");
		const close=async()=>{
			await dialog.locator(".ant-modal-close").click();
			await dialog.waitFor({state:"hidden"});
		};
		await dialog.getByText("1 过滤").click();
		await code("return item.id > 1");
		await dialog.getByText("清空此步骤").click();
		await waitCode("");
		await undo();
		await waitCode("return item.id > 1");
		await redo();
		await waitCode("");
		await dialog.getByText(/插入示例/).click();
		await page.locator(".ant-popover:visible button.ant-btn-text").first().click();
		await editor.locator(".cm-line").first().filter({hasText:/./}).waitFor();
		const example=await content();
		await undo();
		await waitCode("");
		await redo();
		await waitCode(example);
		await dialog.getByText(/插入示例/).click();
		await page.locator(".ant-popover:visible button.ant-btn-text").nth(1).click();
		await dialog.filter({hasText:"替换当前步骤的脚本"}).locator(".ant-btn-primary").click();
		await page.locator(".ant-modal:visible").filter({hasText:"替换当前步骤的脚本"}).waitFor({state:"hidden"});
		await undo();
		await waitCode(example);
		await dialog.getByText("2 排序").click();
		await waitCode("");
		await code("return item.id");
		await dialog.getByText("3 转换").click();
		await waitCode("");
		await code("return item");
		await language("TypeScript");
		await waitCode("");
		await code("return item.id + 1");
		await dialog.getByText("清空此步骤").click();
		await language("JavaScript");
		await waitCode("return item");
		await dialog.getByText("2 排序").click();
		await waitCode("return item.id");
		await editor.focus();
		await undo();
		await waitCode("");
		await dialog.getByText("1 过滤").click();
		await waitCode(example);
		await editor.focus();
		await undo();
		await waitCode("");
		await redo();
		await waitCode(example);
		await dialog.getByText("保存配置",{exact:true}).click();
		await page.getByText("配置已保存").waitFor();
		await close();
		await open();
		await dialog.getByText("2 排序").click();
		await waitCode("");
		await editor.focus();
		await redo();
		await waitCode("return item.id");
		await language("TypeScript");
		await dialog.getByText("3 转换").click();
		await editor.focus();
		await undo();
		await waitCode("return item.id + 1");
		await close();
		await drop("second-history.json",false,[{id:55}]);
		await check([{id:55}]);
		await open();
		await waitCode("");
		await editor.focus();
		await undo();
		assert.equal(await content(),"");
		await close();
		await panel.getByText("history.json",{exact:true}).click();
		await check([{id:2},{id:1},{id:3}]);
		await open();
		await dialog.getByText("3 转换").click();
		await waitCode("return item.id + 1");
		console.log("Script history preserved across clear, insert, stage, language, save, reopen and document switch");
	} else if(process.env.TEST_APPLY_CHECK) {
		const rows=[{unit_id:"3"},{unit_id:["bad"]}];
		await drop("risk.json",false,rows);
		await check(rows);
		await open();
		await dialog.getByText("3 转换").click();
		const create=dialog.getByRole("button",{name:"应用到新文档",exact:true});
		const overwrite=dialog.getByRole("button",{name:"应用到当前文档",exact:true});
		await code("try { item.unit_id = BigInt(unit_id); } catch (_) {}\nreturn item;");
		await dialog.getByText(/未声明/).first().waitFor();
		await run(rows);
		assert(await create.isDisabled() && await overwrite.isDisabled());
		await dialog.getByText("1 过滤").click();
		assert(await create.isDisabled() && await overwrite.isDisabled());
		await dialog.getByText("定位错误").click();
		await page.waitForFunction(()=>window.getSelection()?.toString().includes("BigInt(unit_id)"));
		await code("try {\n  item.unit_id=JSON.parse(item.unit_id);\n  item.done=true;\n} catch (_) {}\nreturn item;");
		const expected=[{unit_id:3,done:true},rows[1]];
		await run(expected);
		await create.click();
		await riskModal.getByText(/解析前先检查/).waitFor();
		assert((await riskModal.innerText()).includes("回退 1 条"));
		await riskModal.getByText("返回优化脚本").click();
		await riskModal.waitFor({state:"hidden"});
		await page.waitForFunction(()=>window.getSelection()?.toString().includes("JSON.parse(item.unit_id)"));
		await overwrite.click();
		await riskModal.getByText("执行结果将覆盖当前文档").waitFor();
		assert.equal(await page.locator(".ant-popconfirm:visible").count(),0);
		await riskModal.getByText("返回优化脚本").click();
		await riskModal.waitFor({state:"hidden"});
		await create.click();
		await riskModal.getByText("仍然执行",{exact:true}).click();
		await dialog.filter({hasText:"过滤、排序、转换"}).waitFor({state:"hidden"});
		await check(expected);
		console.log("Caught undeclared name blocked both writes, preview and jump passed, combined confirmation passed");
	} else if(process.env.TEST_SAMPLE_AST) {
		const fixture=["43","bad",""].map(unit_id=>({properties:"[1,2]",unit_id,custom_printer_text:["a"],unit_price:125,price:1000,amount:500}));
		await drop("orders.json",false,fixture);
		await check(fixture);
		await open();
		await dialog.getByText("3 转换").click();
		await code("item.propertiesCopy = null;\ntry {\n  item.propertiesCopy = JSON.parse(item.properties);\n  item.propertiesCopyString = JSON.stringify(item.propertiesCopy);\n  item.custom_printer_text =    typeof item.custom_printer_text === \"object\"      ? JSON.stringify(item.custom_printer_text)      : null;\n  item.unit_id = JSON.parse(item.unit_id);\n} catch (error) {}\n\nconst d_100 = decimal(100);\nitem.unit_price = decimal(item.unit_price).div(d_100);\nitem.price = decimal(item.price).div(d_100);\nitem.amount = decimal(item.amount).div(d_100);\n\nreturn item;");
		await dialog.getByText("静态检查通过").waitFor();
		await dialog.getByText("运行预览",{exact:true}).click();
		await dialog.getByText(/只读预览/).waitFor();
		assert.equal(await dialog.getByText(/样本回退至原语言执行/).count(),0);
		await dialog.getByText("AST 执行诊断",{exact:true}).click();
		const pop=page.locator(".ant-popover:visible");
		await pop.getByText("样本实际检测").waitFor();
		console.log(await pop.innerText());
		await pop.getByText(/已处理异常 2 条/).waitFor();
		await pop.getByText("第 6 行",{exact:true}).click();
		await page.waitForFunction(()=>window.getSelection()?.toString().includes("JSON.parse(item.unit_id)"));
		await code("return item;");
		await dialog.getByText(/样本回退至原语言执行/).waitFor({state:"hidden"});
		await dialog.getByText("AST 执行诊断",{exact:true}).click();
		await pop.getByText(/AST 3 .* 3 条/).waitFor();
		console.log("Handled exceptions without replay, line selection and invalidation passed");
	} else if(process.env.TEST_MULTILINE) {
		const row={properties:'[1,2]',custom_printer_text:["a"],unit_price:125,price:1000,amount:500};
		await drop("orders.json",false,[row]);
		await check([row]);
		await open();
		await dialog.getByText("3 转换").click();
		const editor=dialog.locator(".json-script-code .cm-content");
		const bar=dialog.locator(".script-lint-bar");
		await code("item.propertiesCopy = null;\nreturn item.");
		await page.keyboard.type("propertiesC");
		await page.locator(".cm-tooltip-autocomplete:visible").getByText("propertiesCopy",{exact:true}).waitFor();
		await page.keyboard.press("Escape");
		await code("item.propertiesCopy = null;\ntry {\n  item.propertiesCopy = JSON.parse(item.properties);\n  item.propertiesCopyString = JSON.stringify(item.propertiesCopy);\n  item.custom_printer_text =    typeof item.custom_printer_text === \"object\"      ? JSON.stringify(item.custom_printer_text)      : null;\n} catch (error) {}\n\nconst d_100 = decimal(100);\nitem.unit_price = decimal(item.unit_price).div(d_100);\nitem.price = decimal(item.price).div(d_100);\nitem.amount = decimal(item.amount).div(d_100);\n\nreturn item;");
		const diagnose=dialog.getByText("AST 执行诊断",{exact:true});
		const diagnosis=page.locator(".ant-popover:visible").getByText(/转换 · 可使用 AST/);
		for(const format of [false,true]) {
			if(format) {
				await bar.getByText("格式化",{exact:true}).click();
				await editor.locator(".cm-line").filter({hasText:/^\s*: null;/}).waitFor();
			}
			await bar.getByText("静态检查通过").waitFor();
			await diagnose.click();
			await diagnosis.waitFor();
			await diagnose.click();
			await diagnosis.waitFor({state:"hidden"});
		}
		await dialog.getByText("应用到新文档",{exact:true}).click();
		await dialog.waitFor({state:"hidden"});
		await check([{...row,custom_printer_text:'["a"]',unit_price:1.25,price:10,amount:5,propertiesCopy:[1,2],propertiesCopyString:'[1,2]'}]);
		console.log("Field completion, valid lint, AST before/after format and new document passed");
	} else if(process.env.TEST_SCRIPT_EDIT) {
		await drop("edit.json");
		await check([{id:2},{id:1},{id:3}]);
		await open();
		const editor=dialog.locator(".json-script-code .cm-content");
		const lines=editor.locator(".cm-line");
		const content=async()=>(await lines.allTextContents()).join("\n");
		const menu=page.locator(".ant-dropdown:visible");
		const action=async(target,label)=>{
			await target.click({button:"right"});
			await menu.getByText(label,{exact:true}).click();
			await menu.waitFor({state:"hidden"});
		};
		const source="const a=1;\nconst b=2;\nconst c=3;\nreturn item.id>a+b-c";
		await code(source);
		const keywords=editor.getByText("const",{exact:true});
		const start=await keywords.first().boundingBox(),end=await keywords.last().boundingBox();
		await page.mouse.move(start.x+1,start.y+start.height/2);
		await page.mouse.down({button:"middle"});
		await page.mouse.move(start.x+1,end.y+end.height/2,{steps:6});
		await page.mouse.up({button:"middle"});
		await page.keyboard.type("//");
		assert.equal(await content(),source.replaceAll("const","//const"));
		await page.keyboard.press("ControlOrMeta+z");
		assert.equal(await content(),source);
		await action(lines.nth(1).getByText("b",{exact:true}),"重命名变量");
		const menuInput=page.getByPlaceholder("新变量名");
		assert.equal(await menuInput.inputValue(),"b");
		await menuInput.press("Escape");
		await menuInput.waitFor({state:"hidden"});

		await dialog.getByText("3 转换").click();
		await code("const amount=item.id;\nreturn amount+1 * 1");
		const usage=lines.nth(1).getByText("amount",{exact:true});
		await usage.click();
		await editor.locator(".cm-script-reference").nth(1).waitFor();
		assert.deepEqual(await editor.locator(".cm-script-reference").allTextContents(),["amount","amount"]);
		await usage.click({modifiers:["ControlOrMeta"]});
		assert(await lines.first().evaluate(line=>line.contains(window.getSelection().focusNode)),"未跳转到变量声明行");
		await page.keyboard.press("F2");
		const rename=page.getByPlaceholder("新变量名");
		await rename.fill("total");
		await rename.press("Enter");
		await rename.waitFor({state:"hidden"});
		assert.equal(await content(),"const total=item.id;\nreturn total+1 * 1");
		const field=editor.getByText("id",{exact:true});
		await field.hover();
		await page.locator(".cm-script-hover").filter({hasText:/样本.*缺失.*null/}).waitFor();
		await lines.nth(1).getByText("total",{exact:true}).click();
		await page.keyboard.press("End");
		for(let i=0;i<4;i++) await page.keyboard.press("ArrowLeft");
		for(let i=0;i<"total+1".length;i++) await page.keyboard.press("Shift+ArrowLeft");
		await action(lines.nth(1).getByText("total",{exact:true}),"格式化选中代码");
		await lines.nth(1).filter({hasText:"total + 1"}).waitFor();
		assert.equal(await content(),"const total=item.id;\nreturn total + 1 * 1");
		await field.click();
		await action(field,"格式化代码");
		await lines.first().filter({hasText:"total = item.id"}).waitFor();
		assert.equal(await content(),"const total = item.id;\nreturn total + 1 * 1;");
		await dialog.locator(".script-lint-bar").getByText("静态检查通过").waitFor();
		await action(field,"运行预览");
		await dialog.getByText(/只读预览/).waitFor();
		await formatted([3,2,4]);
		console.log("Script multi-cursor undo, references, jump, rename, hover and context menu passed");
	} else if(process.env.TEST_SCRIPT_LINT) {
		await drop("lint.json");
		await check([{id:2},{id:1},{id:3}]);
		await open();
		const bar=dialog.locator(".script-lint-bar");
		const editor=dialog.locator(".json-script-code .cm-content");
		const button=dialog.getByRole("button",{name:"运行预览"});
		const content=()=>editor.locator(".cm-line").allTextContents().then(lines=>lines.join("\n"));
		await code("const dayjs=1; return item");
		await bar.getByText(/预置变量/).waitFor();
		assert(await button.isDisabled());
		await dialog.getByText("3 转换").click();
		await dialog.getByText("请先修复过滤脚本错误").click();
		await dialog.getByText("清空此步骤").click();
		await dialog.getByText("3 转换").click();
		await code("item.copy=null; try {item.copy=JSON.parse(item.id)} catch(error){} return item");
		await bar.getByText("静态检查通过").waitFor();
		assert(await button.isEnabled());
		await code("try {item.copy=JSON.parse(properties)} catch(e){} return item");
		await editor.locator(".cm-lintRange-error").waitFor();
		assert(await button.isEnabled());
		await code("return (");
		await bar.getByText(/错误/).waitFor();
		assert(await button.isDisabled());
		for(const [name,bad,good] of [
			["TypeScript","const item=0","return item.id+1"],
			["Lua","local os=1","return item.id+1"],
			["Python","Decimal=1",'return item["id"]+1'],
			["PHP","$item=1;","return $item->id+1;"],
			["Ruby","item=1",'return item["id"]+1'],
			["JavaScript","item=1","return item.id+1"]
		]){
			await dialog.locator(".ant-select").first().click();
			await page.locator(".ant-select-dropdown:visible").getByText(name,{exact:true}).click();
			await code(bad);
			await bar.getByText(/错误/).waitFor();
			assert(await button.isDisabled(),name);
			await code(good);
			await bar.getByText("静态检查通过").waitFor();
			await page.keyboard.press("ControlOrMeta+Alt+l");
			await editor.getByText(/\+ 1/).first().waitFor();
			await page.keyboard.press("ControlOrMeta+z");
			assert.equal(await content(),good);
			console.log(name,"lint, format and undo passed");
		}
		await code("return item.id+1 * 1");
		await page.keyboard.press("End");
		for(let i=0;i<4;i++) await page.keyboard.press("ArrowLeft");
		for(let i=0;i<9;i++) await page.keyboard.press("Shift+ArrowLeft");
		await bar.getByText("格式化",{exact:true}).click();
		await editor.getByText(/\+ 1/).first().waitFor();
		assert.equal(await content(),"return item.id + 1 * 1");
		await run([3,2,4]);
		console.log("Selection formatting and preview passed");
	} else if(process.env.TEST_AST_REPLAY) {
		await panel.locator(".json-editor-file-item").filter({hasText:"replay.json"}).click();
		await page.locator(".continuous-json .cm-content").first().waitFor();
		await open();
		await code("return item.n * 2 > 0");
		await dialog.getByText("2 排序").click();
		await code("return -item.n");
		await dialog.getByText("3 转换").click();
		await code("return item.value * 2");
		const diagnose=dialog.getByText("AST 执行诊断",{exact:true});
		const diagnosis=page.locator(".ant-popover:visible").getByText(/转换 · 可使用 AST/);
		await diagnose.click();
		await diagnosis.waitFor();
		await formatted([6,14,2]);
		await diagnose.click();
		await diagnosis.waitFor({state:"hidden"});
		const elapsed=await dialog.getByText(/预览耗时/).innerText();
		await diagnose.click();
		await diagnosis.waitFor();
		assert.equal(await dialog.getByText(/预览耗时/).innerText(),elapsed);
		await diagnose.click();
		await diagnosis.waitFor({state:"hidden"});
		await dialog.getByText("应用到当前文档",{exact:true}).click();
		await riskModal.getByText(/内存不足/).waitFor();
		await riskModal.getByText("返回优化脚本").click();
		await riskModal.waitFor({state:"hidden"});
		await dialog.getByText("应用到新文档",{exact:true}).click();
		await riskModal.getByText("仍然执行",{exact:true}).click();
		await dialog.filter({hasText:"过滤、排序、转换"}).waitFor({state:"hidden"});
		await check([6,14,2]);
		await page.getByText("查看诊断",{exact:true}).click();
		await dialog.getByText(/全文实际执行/).waitFor();
		console.log(await dialog.innerText());
		assert.equal(calls.filter(path=>path.endsWith("/preview")).length,2);
		assert((await dialog.innerText()).includes("转换 · AST 2 条 · 原语言 1 条"));
	} else if(process.env.TEST_SCRIPT_LIMITS) {
		await drop("limits.json");
		await check([{id:2},{id:1},{id:3}]);
		await open();
		await dialog.getByText("3 转换").click();
		await code("item.id=item.id+1;".repeat(128)+"return item");
		await run([{id:130},{id:129},{id:131}]);
		const create=dialog.getByText("应用到新文档",{exact:true});
		const prompt=riskModal;
		await create.click();
		await prompt.getByText(/128 条语句/).waitFor();
		assert((await prompt.innerText()).includes("分批处理"));
		await prompt.locator(".ant-btn-default").click();
		await prompt.waitFor({state:"hidden"});
		await dialog.getByText("应用到当前文档",{exact:true}).click();
		await prompt.getByText(/128 条语句/).waitFor();
		assert((await prompt.innerText()).includes("分批处理"));
		await prompt.getByText("执行结果将覆盖当前文档").waitFor();
		await prompt.locator(".ant-btn-default").click();
		await prompt.waitFor({state:"hidden"});
		await check([{id:2},{id:1},{id:3}]);
		await code("/*"+"汉".repeat(1400)+"*/return item.id");
		await run([2,1,3]);
		await create.click();
		await prompt.getByText(/4096 字节/).waitFor();
		await prompt.locator(".ant-btn-primary").click();
		await dialog.filter({hasText:"过滤、排序、转换"}).waitFor({state:"hidden"});
		await check([2,1,3]);
		console.log("Script limits, cancel, combined overwrite warning and confirmed creation passed");
	} else if(process.env.TEST_TEMP_RESULT) {
		const initial=calls.length;
		await panel.evaluate(target=>{
			const dataTransfer=new DataTransfer();
			const input=Array.from({length:12000},(_,i)=>({id:i,pad:"x".repeat(960)}));
			dataTransfer.items.add(new File([JSON.stringify(input)],"bounded.json",{type:"application/json"}));
			target.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
		});
		await page.locator(".continuous-toolbar").waitFor();
		await open();
		await code("return item.id >= 1;");
		await dialog.getByText("2 排序").click();
		await code("return -item.id;");
		await dialog.getByText("运行预览",{exact:true}).click();
		await dialog.getByText(/只读预览/).waitFor();
		await dialog.getByText("应用到新文档",{exact:true}).click();
		await dialog.waitFor({state:"hidden",timeout:60000});
		await panel.getByText("bounded-转换.json",{exact:true}).first().waitFor();
		await page.locator(".continuous-json .cm-content").first().waitFor();
		assert(!calls.slice(initial).some(p=>p.includes("/compute/")||p.endsWith("/preview")||p.includes("/chunks/")));
		const checked=await page.evaluate(async()=>{
			const dir=await (await navigator.storage.getDirectory()).getDirectoryHandle("json-script-tmp-v1");
			for await (const handle of dir.values()) {
				const rows=JSON.parse(await (await handle.getFile()).text());
				return rows.length===11999 && rows.every((row,i)=>row.id===11999-i && row.pad.length===960);
			}
		});
		assert(checked);
		console.log("Remote browser local file, WASM sort and temporary OPFS result passed");
	} else if(process.env.TEST_TIMING) {
		page.setDefaultTimeout(180000);
		await page.evaluate(()=>performance.setResourceTimingBufferSize(5000));
		const files=panel.locator(".json-editor-file-item").filter({hasText:"timing.json"});
		const count=process.env.TEST_LARGE_RESULT ? 15000 : 10;
		const marker=String(1500000-count);
		const body=count===10?".json-editor-panel .cm-content":".continuous-json .cm-content";
		const measure=async (label,fn)=>{
			await page.evaluate(()=>performance.clearResourceTimings());
			const start=performance.now(),first=calls.length;
			await fn();
			const elapsed=performance.now()-start;
			const requests=calls.slice(first);
			const chunks=requests.filter(url=>url.includes("/chunks/")).length;
			const other=requests.filter(url=>!url.includes("/chunks/")).map(url=>url.split("/").pop());
			const network=await page.evaluate(()=>{
				const entries=performance.getEntriesByType("resource");
				const parts=entries.filter(e=>e.name.includes("/chunks/"));
				const native=entries.find(e=>e.name.endsWith("/preview"));
				return {
					chunkSpanMs:parts.length?Math.round(Math.max(...parts.map(e=>e.responseEnd))-Math.min(...parts.map(e=>e.startTime))):0,
					chunkBodyBytes:parts.reduce((n,e)=>n+e.decodedBodySize,0),
					previewMs:native && Math.round(native.duration)
				};
			});
			console.log(label,JSON.stringify({ms:Math.round(elapsed),chunks,other,...network}));
		};
		const createLabel=process.env.TEST_BASELINE?"新建文档":"应用到新文档";
		for(const action of [createLabel,"应用到当前文档"]) {
			await files.click();
			await page.locator(".continuous-json .cm-content").first().waitFor();
			await open();
			if(action===createLabel && !process.env.TEST_BASELINE) {
				for(const [label,tip] of [
					["保存配置","仅保存 过滤、排序、转换 脚本，不修改数据"],
					["运行预览","选取少量数据运行脚本预览脚本处理结果"],
					["应用到新文档","将脚本运行结果新建json文档查看"],
					["应用到当前文档","将脚本运行结果覆盖当前json文档"]
				]) {
					const button=dialog.locator("button").filter({hasText:label});
					await button.locator("..").hover();
					console.log("Hover",label);
					await page.getByRole("tooltip").filter({hasText:tip}).waitFor({timeout:4000});
				}
				console.log("All four tooltips passed");
				const first=calls.length;
				await dialog.getByText("3 转换").click();
				await code("return {order_id:item.id,dish_name:item.dish_name,price:item.price,quantity:item.quantity,amount:item.price*item.quantity}");
				const start=performance.now();
				await dialog.getByText("运行预览",{exact:true}).click();
				await dialog.getByText("样本 100 条").waitFor();
				await preview.filter({hasText:"order_id"}).waitFor();
				if(process.env.TEST_SAMPLE_IMAGE) await dialog.screenshot({path:process.env.TEST_SAMPLE_IMAGE});
				console.log("400 MiB field projection",Math.round(performance.now()-start),"ms",calls.slice(first));
				assert(!calls.slice(first).some(p=>p.endsWith("/preview")||p.includes("/chunks/")));
				await dialog.getByText("清空此步骤").click();
				await dialog.getByText("1 过滤").click();
				await code("return false");
				await dialog.getByText("运行预览",{exact:true}).click();
				await dialog.getByText(/已检查 10,000 条，未命中/).waitFor();
				assert(!calls.slice(first).some(p=>p.endsWith("/preview")));
				assert(calls.slice(first).filter(p=>p.includes("/chunks/")).length<=9);
			}
			await code("return index >= length - "+count);
			await page.evaluate(marker=>{
				const state=window.timing={};
				document.addEventListener("click",()=>{state.start=performance.now();},{once:true,capture:true});
				function frame(){
					if(state.start && document.querySelector(".json-script-viewer .cm-content")?.textContent.includes(marker)) state.preview=performance.now();
					else requestAnimationFrame(frame);
				}
				requestAnimationFrame(frame);
			},marker);
			await measure("preview",async()=>{
				await dialog.getByText("运行预览",{exact:true}).click();

				await dialog.getByText(/只读预览/).waitFor();
				await preview.filter({hasText:marker}).waitFor();
				await page.waitForFunction(()=>window.timing.preview);
				console.log("click to preview (ms)",await page.evaluate(()=>Math.round(window.timing.preview-window.timing.start)));
				if(!process.env.TEST_BASELINE) console.log(await dialog.getByText(/预览耗时 \d+\.\d 秒/).innerText());
			});
			const overwrite=action!==createLabel && !process.env.TEST_BASELINE;
			if(overwrite) await ask(true);
			await page.evaluate(({body,marker})=>{
				const state=window.timing={};
				document.addEventListener("click",()=>{state.start=performance.now();},{once:true,capture:true});
				function frame(t){
					if(!document.querySelector(".ant-modal")) state.closed??=t;
					if(document.querySelector(body)?.textContent.includes(marker)) state.body??=t;
					if(!state.body || !state.closed) requestAnimationFrame(frame);
				}
				requestAnimationFrame(frame);
			},{body,marker});
			await measure(action,async()=>{
				if(overwrite) await confirm.locator(".ant-btn-primary").click();
				else await dialog.getByText(action,{exact:true}).click();
				if(!process.env.TEST_BASELINE) {
					await dialog.getByText(/数据处理中 · \d+\.\d秒/).waitFor({timeout:12000});
					const toast=page.locator(".ant-message").getByText(new RegExp("已"+action+"，耗时 \\d+\\.\\d 秒"));
					console.log(await toast.innerText({timeout:30000}));
				}
				await dialog.waitFor({state:"hidden"});
				await page.locator(body).filter({hasText:marker}).first().waitFor();
				await page.waitForFunction(()=>window.timing.body && window.timing.closed);
				console.log("click to close (ms)",await page.evaluate(()=>Math.round(window.timing.closed-window.timing.start)));
				const delta=await page.evaluate(()=>Math.round(window.timing.body-window.timing.closed));
				console.log("body ready relative to dialog close (ms)",delta);
				if(!process.env.TEST_BASELINE) assert(delta<=0);
			});
		}
		const list=(await (await request(base+"/jsonEditor/files")).json()).result;
		const saved=(await (await request(base+"/jsonEditor/files/"+list[0].id)).json()).result;
		if(count>10) {
			assert(saved.large?.parts>1);
			const stats=(await (await request(base+"/jsonEditor/large/"+list[0].id+"/metrics")).json()).result;
			assert.equal(stats.metrics.reduce((total,[n])=>total+n,0),count);
		}
		else assert.deepEqual(JSON.parse(saved.json_text).map(row=>row.id),Array.from({length:10},(_,i)=>1499990+i));
	} else {
	if(process.env.TEST_TOOLBAR) {
		await panel.evaluate(target=>{
			const dataTransfer=new DataTransfer();
			const block=Array(100).fill(JSON.stringify({id:1,list:[1,2],text:"x".repeat(6000)})).join(",");
			dataTransfer.items.add(new File(["["+Array(20).fill(block).join(",")+"]"],"toolbar.json",{type:"application/json"}));
			target.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
		});
		const bar=page.locator(".continuous-toolbar");
		const scroll=page.locator(".continuous-json");
		const first=scroll.locator('[data-index="0"] .cm-content');
		await first.waitFor();
		assert(await bar.getByText("json",{exact:true}).isDisabled());
		assert(await bar.getByRole("button",{name:"复制"}).isDisabled());
		const layout=locator=>locator.evaluate(menu=>{
			const start=menu.getBoundingClientRect();
			return [...menu.querySelectorAll(".jse-button,.jse-separator")].map(el=>{
				const rect=el.getBoundingClientRect();
				return [el.textContent,el.querySelector("path")?.getAttribute("d"),rect.left-start.left,rect.top-start.top,rect.width,rect.height];
			});
		});
		const assertMenuOnly=async()=>{
			const gap=await bar.evaluate(menu=>{
				const content=document.querySelector(".continuous-json-shell");
				return content.getBoundingClientRect().top-menu.getBoundingClientRect().bottom;
			});
			assert(Math.abs(gap)<=1,"Unexpected gap below toolbar: "+gap);
			assert.equal(await page.locator(".continuous-menu-host :is(.cm-content,.jse-tree-mode .jse-contents,.jse-table-mode .jse-contents):visible").count(),0);
		};
		await assertMenuOnly();
		const wide=await layout(bar);
		assert(wide.length>=12);
		await bar.screenshot({path:process.env.TEST_TOOLBAR+"-wide.png"});
		const bounds=await bar.boundingBox();
		await page.screenshot({path:process.env.TEST_TOOLBAR+"-content.png",clip:{...bounds,height:145}});
		await page.setViewportSize({width:1080,height:860});
		await bar.screenshot({path:process.env.TEST_TOOLBAR+"-narrow.png"});
		await assertMenuOnly();
		const narrow=await layout(bar);
		await bar.getByTitle("全文查找").click();
		await page.getByPlaceholder("查找内容").waitFor();
		await page.getByRole("button",{name:"关闭查找"}).click();
		await bar.getByTitle("折叠所有").click();
		const folded=scroll.locator(".root-summary");
		await folded.waitFor({timeout:4000});
		await first.waitFor({state:"detached"});
		await bar.getByTitle("展开所有").click();
		await first.waitFor();
		await scroll.evaluate(el=>el.scrollTop=el.scrollHeight);
		await first.waitFor({state:"detached"});
		await bar.getByTitle("折叠所有").click();
		await folded.waitFor();
		await bar.getByTitle("展开所有").click();
		await first.waitFor();
		await bar.getByText("树形视图").click();
		const child=scroll.locator('.jse-root > .jse-items > .jse-json-node .jse-items').first();
		await child.waitFor();
		await assertMenuOnly();
		const treeMenu=await layout(bar);
		await bar.getByTitle("折叠所有").click();
		await folded.waitFor();
		await child.waitFor({state:"detached",timeout:5000});
		await bar.getByTitle("展开所有").click();
		await child.waitFor();
		await bar.getByText("表格视图").click();
		await scroll.locator(".jse-table-mode").first().waitFor();
		await assertMenuOnly();
		const tableMenu=await layout(bar);
		await bar.getByText("文本视图").click();
		await first.waitFor();
		assert.equal(await folded.count(),0);
		await bar.getByTitle("折叠所有").click();
		await folded.first().waitFor();
		await drop("switch.json");
		await check([{id:2},{id:1},{id:3}]);
		const small=page.locator(".json-editor-container .jse-menu");
		await small.screenshot({path:process.env.TEST_TOOLBAR+"-small-narrow.png"});
		assert.deepEqual(await layout(small),narrow);
		await small.getByText("树形视图").click();
		await small.locator(".jse-contextmenu").waitFor();
		assert.deepEqual(await layout(small),treeMenu);
		await small.getByText("表格视图").click();
		await page.locator(".json-editor-container .jse-table-mode").waitFor();
		assert.deepEqual(await layout(small),tableMenu);
		await small.getByText("文本视图").click();
		await small.locator(".jse-format").waitFor();
		await page.setViewportSize({width:1440,height:900});
		await small.screenshot({path:process.env.TEST_TOOLBAR+"-small-wide.png"});
		assert.deepEqual(await layout(small),wide);
		await panel.locator(".json-editor-file-item").filter({hasText:"toolbar.json"}).click();
		await folded.first().waitFor();
		await bar.getByTitle("展开所有").click();
		await folded.first().waitFor({state:"detached"});
		console.log("Toolbar, folding and per-file preference passed");
	}
	await drop("pipeline.json");
	await check([{id:2},{id:1},{id:3}]);
	await open();
	await formatted([{id:2},{id:1},{id:3}]);
	if(!process.env.TEST_BASELINE) {
		const viewport=page.viewportSize();
		for(const width of [viewport.width,640]) {
			await page.setViewportSize({...viewport,width});
			const inputs=await dialog.getByText("输入变量",{exact:true}).boundingBox();
			const libraries=await dialog.getByText("已引入",{exact:true}).boundingBox();
			const last=await dialog.getByTitle("查看 lossless-json 用法").boundingBox();
			assert(libraries.y>=inputs.y+inputs.height && Math.abs(inputs.x-libraries.x)<2);
			assert(last.x+last.width<=width);
		}
		await page.setViewportSize(viewport);
		await dialog.getByTitle("查看 dayjs 用法").click();
		const api=page.locator(".ant-modal:visible").filter({hasText:"dayjs(value).unix()"});
		await api.getByText("dayjs(value).unix()",{exact:true}).waitFor();
		await api.locator(".ant-modal-close").click();
		await api.waitFor({state:"hidden"});
		await code("return item");
		await page.keyboard.type(".");
		await dialog.locator(".cm-tooltip-autocomplete .cm-completionLabel").filter({hasText:/^id$/}).first().waitFor();
		await page.keyboard.press("Escape");
		await dialog.getByText("清空此步骤").click();
		console.log("Document field suggestions and dependency examples passed");
	}
	await dialog.getByTitle("查看 item 用法").click();
	const help=page.locator(".ant-modal:visible").filter({hasText:"item · 变量用法"});
	await help.getByText("return item.id === 2").waitFor();
	await help.locator(".ant-modal-close").click();
	await help.waitFor({state:"hidden"});
	const insert=async (title)=>{
		await dialog.getByText("插入示例").click();
		const menu=page.locator(".ant-popover:visible");
		await menu.getByPlaceholder("搜索字段或示例").fill("id");
		await menu.getByText(title,{exact:true}).click();
	};
	await insert("id 等于 2");
	if(!process.env.TEST_BASELINE) await observeTimer();
	await run([{id:2}]);
	if(!process.env.TEST_BASELINE) await checkTimer("运行预览");
	if(!process.env.TEST_BASELINE) {
		const viewport=page.viewportSize();
		for(const [width,height] of [[640,540],[640,420],[1280,540]]) {
			await page.setViewportSize({width,height});
			await page.waitForFunction(()=>{
				const buttons=document.querySelectorAll(".json-pipeline-actions button");
				return buttons.length && Array.from(buttons).every(button=>{
					const rect=button.getBoundingClientRect();
					return rect.top>=0 && rect.bottom<=innerHeight &&
						button.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
				});
			});
			const actions=dialog.locator(".json-pipeline-actions");
			const before=await actions.boundingBox();
			await dialog.locator(".json-script-layout").evaluate(el=>el.scrollTop=el.scrollHeight);
			assert.deepEqual(await actions.boundingBox(),before);
		}
		await page.setViewportSize(viewport);
	}
	await insert("id 大于 1");
	const replace=page.locator(".ant-modal:visible").filter({hasText:"替换当前步骤的脚本"});
	await replace.locator(".ant-btn-default").click();
	await replace.waitFor({state:"hidden"});
	assert.equal(await dialog.locator(".json-script-code .cm-content").textContent(),"return item.id === 2");
	await insert("id 大于 1");
	await replace.locator(".ant-btn-primary").click();
	await replace.waitFor({state:"hidden"});
	await run([{id:2},{id:3}]);
	await code("while(true) {}");
	await dialog.getByText("运行预览",{exact:true}).click();
	await dialog.getByText("停止").click();
	await dialog.getByText("运行预览").waitFor();
	assert(await dialog.getByText("应用到当前文档").isDisabled());
	await code("return item.id < 3;");
	await dialog.getByText("2 排序").click();
	await code("return item.id;");
	await dialog.getByText("3 转换").click();
	await code("return item.id * 10;");
	await run([10,20]);
	await code("return item.id * 11;");
	assert(await dialog.getByText("应用到当前文档").isDisabled());
	await code("return item.id * 10;");
	await run([10,20]);
	await check([{id:2},{id:1},{id:3}]);
	await apply();
	await check([10,20]);
	await page.locator(".jse-undo").first().click();
	await check([{id:2},{id:1},{id:3}]);
	await page.locator(".jse-redo").first().click();
	await check([10,20]);
	console.log("Preview, apply, undo and redo passed");
	await drop("oversize.json",true);
	await page.locator(".continuous-toolbar").waitFor();
	await open();
	await dialog.getByText("仅显示开头片段").waitFor();
	await insert("id 等于 2");
	assert.equal(await dialog.locator(".json-script-code .cm-content").textContent(),"return item.id === 2");
	await code("return item.id === 1;");
	await run([{id:1}]);
	if(process.env.TEST_PREVIEW) await dialog.screenshot({path:process.env.TEST_PREVIEW});
	await dialog.getByText("保存配置").click();
	await page.getByText("配置已保存",{exact:true}).waitFor();
	assert(await dialog.isVisible());
	assert.equal(await dialog.locator(".json-script-code .cm-content").textContent(),"return item.id === 1;");
	await formatted([{id:1}]);
	await dialog.locator(".ant-modal-close").click();
	await dialog.waitFor({state:"hidden"});
	if(remote) assert(!calls.some(p=>p.includes("/compute/")||p.endsWith("/preview")||p.includes("/chunks/")));
	await page.getByRole("button",{name:"上传云端"}).last().click();
	await page.getByRole("button",{name:"上传云端"}).last().waitFor({state:"hidden"});
	const list=async()=> (await (await request(base+"/jsonEditor/files")).json()).result;
	const cloud=(await list()).find(f=>f.name==="oversize.json");
	assert(cloud.large);
	await open();
	await run([{id:1}]);
	assert(!calls.includes("/jsonEditor/large/"+cloud.id+"/preview"));
	await apply(true);
	assert(calls.includes("/jsonEditor/large/"+cloud.id+"/preview"));
	await check([{id:1}]);
	const read=async()=> (await (await request(base+"/jsonEditor/files/"+cloud.id)).json()).result;
	assert.deepEqual(JSON.parse((await read()).json_text),[{id:1}]);
	await page.locator(".jse-undo").first().click();
	await page.locator(".continuous-toolbar").waitFor();
	assert((await read()).large);
	if(!process.env.TEST_BASELINE) {
		const prefs=async()=> (await (await request(base+"/jsonEditor/files/"+cloud.id+"/preferences")).json()).result.prefs.pipeline;
		const previous=await prefs();
		await open();
		const filter="return item.id === 1 && true;";
		await code(filter);
		await run([{id:1}]);
		const create=dialog.getByText("应用到新文档",{exact:true});
		await page.route("**/jsonEditor/large/"+cloud.id+"/preview",route=>route.fulfill({
			json:{code:400,success:false,message:"模拟全文处理失败"}
		}),{times:1});
		await create.click();
		await dialog.getByText("模拟全文处理失败").waitFor();
		assert.deepEqual(await prefs(),previous);
		await observeTimer();
		await create.click();
		await dialog.waitFor({state:"hidden"});
		await checkTimer("应用到新文档");
		await check([{id:1}]);
		assert.equal((await prefs()).filter,filter);
		assert((await read()).large);
		console.log("New document failure preserves source preferences, success saves them");
	}
	await panel.locator(".json-editor-file-item").filter({hasText:"pipeline.json"}).click();
	await check([10,20]);
	await page.locator(".jse-undo").first().click();
	await check([{id:2},{id:1},{id:3}]);
	await page.locator(".jse-sort").first().click();
	await dialog.getByText(process.env.TEST_BASELINE?"过滤、排序与转换":"过滤、排序、转换").waitFor();
	await dialog.getByText("升序").waitFor();
	await dialog.locator(".ant-modal-close").click();
	console.log("Oversize member, cloud preview, preferences, replace, rollback and switch passed",remote?"remote":"loopback");
	if(process.env.TEST_EXAMPLES) {
		await panel.evaluate(target=>{
			const transfer=new DataTransfer();
			const sample=JSON.stringify([{price:1200,quantity:2,dish_name:"柠檬茶",tags:["冷饮"],active:true},{price:800,quantity:1,dish_name:"红茶",tags:[],active:false}]);
			transfer.items.add(new File([sample],"orders.json",{type:"application/json"}));
			target.dispatchEvent(new DragEvent("drop",{dataTransfer:transfer,bubbles:true}));
		});
		await panel.getByText("orders.json").waitFor();
		await open();
		await dialog.getByText("插入示例").click();
		const menu=page.locator(".ant-popover:visible");
		await menu.getByText("price 等于 1200").hover();
		await menu.getByText("return item.price === 1200").waitFor();
		await page.screenshot({path:process.env.TEST_EXAMPLES});
		await menu.getByText("price 等于 1200").click();
		await dialog.locator(".ant-modal-close").click();
		await dialog.waitFor({state:"hidden"});
	}
	if(remote && process.env.TEST_400_MIB) {
		page.setDefaultTimeout(150000);
		const initial=calls.length;
		await panel.evaluate(target=>{
			const dataTransfer=new DataTransfer();
			const parts=['[{"id":2,"pad":"',...Array(399).fill(new Blob(["x".repeat(1024*1024)]))];
			const end='"},{"pad":"ok","id":1}]';
			parts.push("x".repeat(1024*1024-parts[0].length-end.length),end);
			const file=new File(parts,"huge.json",{type:"application/json"});
			if(file.size!==400*1024*1024) throw Error("fixture size");
			dataTransfer.items.add(file);
			target.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
		});
		await page.locator(".continuous-toolbar").waitFor();
		await open();
		await insert("id 等于 2");
		assert.equal(await dialog.locator(".json-script-code .cm-content").textContent(),"return item.id === 2");
		await code('return typeof item.pad === "string" && item.pad.length < 3 && item.id === 1;');
		await run([{pad:"ok",id:1}]);
		assert(!calls.slice(initial).some(p=>p.includes("/compute/")||p.endsWith("/preview")||p.includes("/chunks/")));
		console.log("400 MiB remote local preview passed");
	}
	}
} catch(error) {
	console.error((await page?.locator("body").innerText())?.slice(-550),await page?.locator(".ant-message").allInnerTexts());
	throw error;
} finally {
	await browser?.close(); service.kill(); await rm(dir,{recursive:true,force:true});
}
