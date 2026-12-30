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
let browser,page;
try {
	await cp(process.env.TEST_DIST || join(packaged,"web"),join(dir,"web"),{recursive:true});
	if(process.env.TEST_TIMING) await seedOrders();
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
	const drop=async(name,large=false)=>panel.evaluate((target,{name,large})=>{
		const dataTransfer=new DataTransfer();
		const data=large ? ['[{"id":2,"pad":"',"x".repeat(11*1024*1024),'"},{"id":1}]'] : ['[{"id":2},{"id":1},{"id":3}]'];
		dataTransfer.items.add(new File(data,name,{type:"application/json"}));
		target.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
	},{name,large});
	const dialog=page.locator(".ant-modal:visible");
	const code=async text=>{
		await dialog.locator(".json-script-code .cm-content").click();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.insertText(text);
	};
	const open=async()=>{
		await page.locator('button[title="脚本转换与过滤"]:visible').first().click();
		await dialog.getByText(process.env.TEST_BASELINE?"过滤、排序与转换":"过滤、排序、转换").waitFor();
	};
	const preview=dialog.locator(".json-script-viewer .cm-content");
	const formatted=async expected=>{
		assert.equal(await preview.getAttribute("contenteditable"),"false");
		assert.equal((await preview.locator(".cm-line").allTextContents()).join("\n"),JSON.stringify(expected,null,2));
		assert(await preview.locator(".cm-line span").count()>0);
	};
	const run=async expected=>{
		await dialog.getByText("运行预览").click();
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
		assert(!await dialog.getByText(/应用到当前文档中/).isVisible());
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
			await confirm.locator(".ant-btn-primary").click();
		}
		await dialog.waitFor({state:"hidden"});
	};
	const check=async expected=>{
		await page.waitForFunction(want=>{
			const lines=document.querySelectorAll(".json-editor-panel .cm-content .cm-line");
			try{return JSON.stringify(JSON.parse([...lines].map(l=>l.textContent).join("")))===want;}catch{return false;}
		},JSON.stringify(expected));
	};
	if(process.env.TEST_TEMP_RESULT) {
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
		await dialog.getByText("运行预览").click();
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
				await dialog.getByText("运行预览").click();
				await dialog.getByText("样本 100 条").waitFor();
				await preview.filter({hasText:"order_id"}).waitFor();
				if(process.env.TEST_SAMPLE_IMAGE) await dialog.screenshot({path:process.env.TEST_SAMPLE_IMAGE});
				console.log("400 MiB field projection",Math.round(performance.now()-start),"ms",calls.slice(first));
				assert(!calls.slice(first).some(p=>p.endsWith("/preview")||p.includes("/chunks/")));
				await dialog.getByText("清空此步骤").click();
				await dialog.getByText("1 过滤").click();
				await code("return false");
				await dialog.getByText("运行预览").click();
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
				await dialog.getByText("运行预览").click();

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
					await dialog.getByText(new RegExp(action+"中 [1-9]\\d*\\.\\d 秒")).waitFor({timeout:12000});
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
		const folded=scroll.locator(".cm-foldPlaceholder");
		await folded.first().waitFor({timeout:4000});
		await scroll.evaluate(el=>el.scrollTop=el.scrollHeight);
		await first.waitFor({state:"detached"});
		await scroll.locator('[data-index] .cm-foldPlaceholder').first().waitFor();
		await bar.getByTitle("展开所有").click();
		await folded.first().waitFor({state:"detached"});
		await scroll.evaluate(el=>el.scrollTop=0);
		await first.waitFor();
		await bar.getByText("树形视图").click();
		const child=scroll.locator('.jse-root > .jse-items > .jse-json-node .jse-items').first();
		await child.waitFor();
		await assertMenuOnly();
		const treeMenu=await layout(bar);
		await bar.getByTitle("折叠所有").click();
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
	await run([{id:2}]);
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
	await dialog.getByText("运行预览").click();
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
		await create.click();
		await dialog.waitFor({state:"hidden"});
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
