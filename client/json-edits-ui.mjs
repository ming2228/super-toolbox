// From the project root, point SUPER_TOOLBOX_TEST_BIN at the release server.
// Optional CLOUD=1 verifies writes against a disposable service; TOOLBAR=1
// or MIXED=1 exercises toolbar-only or alternating toolbar/keyboard history.
import {createRequire} from "node:module";
import {mkdtemp, rm, cp} from "node:fs/promises";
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
	await cp(process.env.TEST_DIST || "app-client/dist",join(dir,"web"),{recursive:true});
	const remote = !!process.env.TEST_REMOTE_WEB;
	const origin = remote ? base.replace("127.0.0.1","toolbox.test") : base;
	browser = await chromium.launch({channel:"chrome",headless:true,args:["--no-proxy-server",...(remote ? ["--unsafely-treat-insecure-origin-as-secure="+origin] : []),"--host-resolver-rules=MAP toolbox.test 127.0.0.1"]});
	page = await browser.newPage({viewport:{width:1500,height:900}});
	page.setDefaultTimeout(15000);
	await page.goto(origin+"/json-editor");
	await page.locator("#username").fill("root");
	if (await page.locator("#server").isVisible()) await page.locator("#server").fill(origin);
	await page.locator('input[type="password"]').fill(password);
	await page.locator('button[type="submit"]').click();
	await page.getByText("JSON 编辑器",{exact:true}).first().click();
	await page.locator(".json-editor-file-panel").waitFor();
	const menu=page.locator(".continuous-toolbar");
	const block=page.locator('.continuous-json [data-index="0"]');
	const list=page.locator(".json-editor-file-panel");
	const errors=[];
	page.on("pageerror",e=>errors.push(e.message));
	const labels=["BravoWord","AlphaWord"];
	for (const [mode,selector] of [["文本视图",".cm-content"],["树形视图",".jse-tree-mode"],["表格视图",".jse-table-mode"]]) {
		try {
			if(process.env.MODE && !mode.startsWith(process.env.MODE))continue;
			await list.evaluate((el,name)=>{
				const members=Array.from({length:21000},(_,i)=>JSON.stringify({id:i,name:["AlphaWord","BravoWord","CharlieWord"][i]??"x".repeat(540)}));
				const dataTransfer=new DataTransfer();
				dataTransfer.items.add(new File(["[",members.join(","),"]"],name+".json",{type:"application/json"}));
				el.dispatchEvent(new DragEvent("drop",{dataTransfer,bubbles:true}));
			},mode);
			await list.getByText(mode+".json",{exact:true}).waitFor();
			await page.locator(".json-editor-page:not([inert])").waitFor();
			const status=page.getByTestId("json-save-status");
			let cloud;
			if(process.env.CLOUD){
				const upload=page.getByRole("button",{name:/上\s*传(云端)?$/}).last();
				await upload.click();
				await upload.waitFor({state:"detached",timeout:60000});
				await status.filter({hasText:"已保存"}).waitFor();
				cloud=(await (await request(base+"/jsonEditor/files")).json()).result.find(f=>f.name===mode+".json");
				assert.ok(cloud);
			}
			await menu.getByText(mode,{exact:true}).click();
			const editor=block.locator(selector).first();
			const word=text=>editor.getByText(text,{exact:false}).last();
			await word(mode==="树形视图"?"AlphaWord":"CharlieWord").waitFor();
			await editor.evaluate(el=>{window.testEditor=el});
			const verify=async (n,phase)=>{
				await page.waitForFunction(({selector,n,labels})=>{
					const el=document.querySelector('.continuous-json [data-index="0"] '+selector);
					if(selector===".jse-tree-mode") return el?.textContent.includes((1000-n)+"\n") || el?.textContent.replace(/\s+/g," ").includes((1000-n)+" items");
					return el && el.textContent.includes("CharlieWord") && labels.every((label,i)=>el.textContent.includes(label)===(i>=n));
				},{selector,n,labels},{timeout:3000});
				const stable=await editor.evaluate(el=>window.testEditor===el);
				console.log(mode,phase,"mounted",stable);
				if(!stable)errors.push(mode+phase+" remounted");
			};
			for (const [i,label] of labels.entries()) {
				if(mode==="文本视图"){
					await word(label).click();
					await page.keyboard.press("Home");
					await page.keyboard.press("Home");
					await page.keyboard.press("ArrowUp");
					await page.keyboard.press("ArrowUp");
					await page.keyboard.press("Home");
					for(let j=0;j<4;j++)await page.keyboard.press("Shift+ArrowDown");
					assert.match(await page.evaluate(()=>getSelection().toString()),new RegExp(label));
				} else if (mode==="树形视图") {
					await editor.locator(".jse-root > .jse-items > .jse-json-node").nth(1-i).locator(".jse-index").first().click();
				} else await word(label).click();
				await page.keyboard.press("Delete");
				await verify(i+1,"delete"+i);
			}
			console.log("focus",await page.evaluate(()=>[document.activeElement.tagName,document.activeElement.className]));
			let actions=0;
			const key=async (redo,n)=>{
				console.log(mode,redo?"redo":"undo",n,await page.evaluate(()=>[document.activeElement.tagName,document.activeElement.className]));
				if(process.env.TOOLBAR || (process.env.MIXED && ++actions%2===0)) await menu.getByTitle(redo?"重做":"撤销",{exact:true}).click({timeout:1800});
				else await page.keyboard.press(redo?"ControlOrMeta+Shift+z":"ControlOrMeta+z");
				await verify(n,redo?"redo":"undo");
			};
			await key(false,1);
			await key(false,0);
			await key(true,1);
			await key(true,2);
			await page.keyboard.press("ControlOrMeta+s");
			if(cloud) {
				await status.filter({hasText:"已保存"}).waitFor();
				const chunk=async()=> (await (await request(base+"/jsonEditor/large/"+cloud.id+"/chunks/0")).json()).result.text;
				const text=await chunk();
				assert(!text.includes("AlphaWord") && !text.includes("BravoWord") && text.includes("CharlieWord"));
				console.log(mode,"server verified");
			} else await page.waitForTimeout(500);
			await key(false,1);
			await key(false,0);
			if(cloud) {
				await status.filter({hasText:"已保存"}).waitFor();
				const text=(await (await request(base+"/jsonEditor/large/"+cloud.id+"/chunks/0")).json()).result.text;
				assert(text.includes("AlphaWord")&&text.includes("BravoWord"));
			}
			const query=page.getByPlaceholder("查找内容");
			for(const text of ["AlphaWord","CharlieWord"]){
				if(mode==="树形视图"){
					const row=editor.locator(".jse-root > .jse-items > .jse-json-node").nth(text==="AlphaWord"?0:2);
					if(!await row.locator(".jse-items").count())await row.locator(".jse-expand").first().click();
				}
				await word(text).dblclick();
				if(mode!=="文本视图") await page.keyboard.press("ControlOrMeta+a");
				const selected=await page.evaluate(()=>getSelection().toString());
				assert.equal(selected,text);
				await page.keyboard.press(text==="AlphaWord"?"ControlOrMeta+f":"ControlOrMeta+h");
				await query.waitFor();
				assert.equal(await query.inputValue(),text);
			}
			await query.press("Escape");
			console.log(mode,"search passed");
		} catch(e) {
			errors.push(mode+" "+e);
			console.log(mode,e,await block.textContent({timeout:1000}).then(t=>t.slice(0,350)).catch(()=>""));
		}
		await page.reload();
		await list.waitFor();
	}
	assert.deepEqual(errors,[]);
} finally { await browser?.close();service.kill();await rm(dir,{recursive:true,force:true}); }
