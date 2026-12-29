// Run with Playwright on NODE_PATH and Chrome installed. No model downloads or external traffic.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";
import {PDFDocument, rgb} from "pdf-lib";

const require = createRequire(import.meta.url);
const {chromium} = require("playwright");
const worker = await readFile(require.resolve("pdfjs-dist/build/pdf.worker.min.mjs"));
const bundle = await build({
	stdin: {resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "tsx", contents: `
		import {createRoot} from "react-dom/client";
		import {App, ConfigProvider, theme} from "antd";
		import {MemoryRouter} from "react-router-dom";
		import {AiCaptureInbox, useAiRecipient, sendToAi} from "./src/components/ai/captureBridge";
		import Page from "./src/pages/AiPage.tsx";
		function Sender() {
			const recipient = useAiRecipient();
			return recipient ? <button onClick={() => sendToAi(recipient, document.createElement("canvas"))}>发送到 AI</button> : null;
		}
		createRoot(document.getElementById("root")).render(
			<ConfigProvider theme={{algorithm:theme.darkAlgorithm}}><App><MemoryRouter>
				{window.toolboxCapture?.ticket ? <Sender /> : <AiCaptureInbox enabled={true}><Page /></AiCaptureInbox>}
			</MemoryRouter></App></ConfigProvider>
		);
	`},
	plugins: [{name:"pdf-worker", setup(b) {
		b.onResolve({filter:/worker.min.mjs\?url$/}, () => ({path:"/worker.js", namespace:"worker"}));
		b.onLoad({filter:/.*/, namespace:"worker"}, () => ({contents:'export default "/worker.js"'}));
	}}],
	bundle:true, write:false, jsx:"automatic", format:"esm", outdir:"out", define:{"process.env.NODE_ENV":'"production"'},
});
const browser = await chromium.launch({channel:"chrome", headless:true});
try {
	const context = await browser.newContext();
	const page = await context.newPage();
	page.setDefaultTimeout(6000);
	const errors = [], requests = [];
	let holdTranslation, finishLoad;
	const heldLoad = new Promise(resolve => { finishLoad = resolve; });
	const pendingTranslation = new Promise(resolve => { holdTranslation = resolve; });
	const models = ["hy18", "hy7", "ocr"].map(id => ({id, name:id, size:2048, installed:true, source:"test"}));
	const status = {binaryOcr:process.env.BINARY_OCR === '1', models, builtinOcr:true, path:"fixture", backends:["cpu"], availableBackends:["cpu", "cuda"],
		jobs:[], runtimes:[], runtime:{busy:false}, settings:{device:"auto", backend:"auto", idleSeconds:120}};
	page.on("pageerror", e => errors.push(e.message));
	await page.route("**/*", async route => {
		const req = route.request(), path = new URL(req.url()).pathname;
		if (path === "/") return route.fulfill({contentType:"text/html", body:'<!doctype html><meta charset="utf-8"><div id="root"></div>'});
		if (path === "/worker.js") return route.fulfill({contentType:"text/javascript", body:worker});
		if (path !== "/ai") return route.abort();
		let data;
		if (req.headers()["content-type"] === "application/octet-stream") {
			assert.equal(status.binaryOcr,true);
			const body = req.postDataBuffer();
			const offset = body.indexOf(10);
			data = JSON.parse(body.subarray(0,offset));
			assert.equal(data.action,"ocr");
			assert.equal(data.image,undefined);
			assert.equal(body.subarray(offset+1,offset+4).toString("hex"),"ffd8ff");
			data.image = "data:image/jpeg;base64," + body.subarray(offset+1).toString("base64");
		} else {
			data = req.postDataJSON();
			if (data.action === "ocr") assert.equal(status.binaryOcr,false);
		}
		if (data.action === "ocr") console.log("OCR upload bytes",req.postDataBuffer().length);
		requests.push(data);
		let result = true;
		if (data.action === "status") result = status;
		if (data.action === "devices") result = [{id:"cuda:CUDA0", name:"GPU", freeMB:256, totalMB:1024}];
		if (data.action === "translate" && data.text === "hold") await pendingTranslation;
		if (data.action === "translate") result = {text:data.id + " translation", device:"CPU"};
		if (data.action === "ocr") result = {text:data.mode === "table" ? "<fcel>Item<fcel>Price<nl><fcel>Apple<fcel>3.00<nl>" : "recognized", device:"CPU"};
		if (data.action === "settings") status.settings.idleSeconds = data.idleSeconds;
		if (data.action === "load" && data.id === "hy7") { await heldLoad; return route.abort().catch(() => {}); }
		if (data.action === "load") status.runtimes.push({id:data.id, device:"CPU", busy:false, queued:0});
		if (data.action === "download") {
			status.jobs = status.jobs.filter(j => j.id !== data.id);
			status.jobs.push({id:data.id, file:"model.gguf", message:"下载 model.gguf", done:1048576, total:2097152});
		}
		if (data.action === "cancel" && data.scope === "download") status.jobs = status.jobs.filter(j => j.id !== data.id);
		if (data.action === "unload") status.runtimes = status.runtimes.filter(r => r.id !== data.id);
		return route.fulfill({json:{success:true, code:200, result, message:"ok"}});
	});
	await page.goto("http://127.0.0.1:18081/");
	for (const file of bundle.outputFiles) {
		if (file.path.endsWith(".js")) await page.addScriptTag({type:"module", content:file.text});
		else if (file.path.endsWith(".css")) await page.addStyleTag({content:file.text});
	}
	await page.addStyleTag({content:"body{margin:0}"});
	await page.setViewportSize({width:1660,height:980});
	const aligned = async selector => {
		await page.waitForFunction(selector => {
			const panels = [...document.querySelectorAll(selector)].map(p => p.getBoundingClientRect());
			return panels.length >= 2 && panels.every(p => Math.abs(innerHeight - p.bottom - 18) < 2);
		}, selector);
	};
	const button = name => page.getByRole("button", {name});
	const choose = async (name, option) => {
		await page.getByLabel(name, {exact:true}).click();
		await page.locator(".ant-select-item-option-content").getByText(option, {exact:true}).click();
	};
	const tab = name => page.getByRole("tab", {name}).click();
	await page.getByLabel("原文").fill("bank");
	await page.getByText("术语与上下文").click();
	await page.getByLabel("术语", {exact:true}).fill("bank=河岸");
	await aligned(".ai-translation > .ai-panel");
	await page.setViewportSize({width:1360,height:830});
	await aligned(".ai-translation > .ai-panel");
	await page.setViewportSize({width:1660,height:980});
	await aligned(".ai-translation > .ai-panel");
	await page.waitForFunction(() => [...document.querySelectorAll(".ai-advanced .ai-count")].filter(c =>
		c.getBoundingClientRect().bottom < c.closest(".ant-collapse").getBoundingClientRect().bottom).length === 2);
	await choose("翻译模型", "双模型对比");
	await button("对比翻译").click();
	await page.waitForFunction(() => document.querySelector('textarea[aria-label="hy7"]')?.value === "hy7 translation");
	const sent = requests.filter(x => x.action === "translate");
	assert.deepEqual(sent.map(x => x.id).sort(), ["hy18", "hy7"]);
	assert.ok(sent.every(x => x.terms === "bank=河岸" && x.target === "中文"));
	await tab("图文识别");
	await aligned(".ai-ocr > .ai-panel");
	const pdf = await PDFDocument.create();
	for (const value of [0,1]) pdf.addPage([100,100]).drawRectangle({width:100, height:100, color:rgb(value,0,0)});
	await page.locator('input[type="file"]').setInputFiles({name:"input.pdf", mimeType:"application/pdf", buffer:Buffer.from(await pdf.save())});
	await page.getByAltText("第 1 页预览").waitFor();
	await choose("识别模式", "文档转 Markdown");
	await button("开始识别").click();
	await page.getByText("CPU · 已处理 2 / 2 页").waitFor();
	const scanned = requests.filter(x => x.action === "ocr");
	assert.equal(scanned.length, 2);
	assert.ok(scanned[0].batchId && scanned[0].batchId === scanned[1].batchId);
	await page.getByRole("button", {name:"开始识别"}).waitFor();
	assert.ok(requests.some(x => x.action === "endBatch" && x.batchId === scanned[0].batchId));
	assert.ok(scanned.every(x => x.mode === "text" && x.image.startsWith("data:image/jpeg;base64,")));
	assert.notEqual(scanned[0].image, scanned[1].image);
	await page.locator(".ai-document").getByText("recognized").waitFor();
	await choose("结果页码", "第 2 页");
	await page.getByAltText("第 2 页预览").waitFor();
	const downloaded = page.waitForEvent("download");
	await button("导出全部页").click();
	const md = await downloaded;
	assert.equal(md.suggestedFilename(), "input-OCR.md");
	assert.match(await readFile(await md.path(), "utf8"), /## 第 1 页[\s\S]*## 第 2 页/);
	await page.evaluate(async () => {
		const canvas = document.createElement("canvas");
		const data = new DataTransfer();
		const blob = await new Promise(resolve => canvas.toBlob(resolve));
		data.items.add(new File([blob], "pasted.png", {type:"image/png"}));
		window.dispatchEvent(new ClipboardEvent("paste", {clipboardData:data}));
	});
	await page.getByText("pasted.png").waitFor();
	await choose("识别模式", "表格识别");
	await button("开始识别").click();
	await page.getByText("CPU · 已处理 1 / 1 页").waitFor();
	assert.equal(requests.filter(x => x.action === "ocr").at(-1).mode, "table");
	await page.getByRole("cell").filter({hasText:"3.00"}).waitFor();
	await page.getByText("原始结果", {exact:true}).click();
	assert.match(await page.getByLabel("识别结果").inputValue(), /<fcel>Apple/);
	await page.getByText("表格", {exact:true}).click();
	for (const format of ["CSV", "XLSX", "JSON"]) {
		const file = page.waitForEvent("download");
		await button("导出 " + format).click();
		assert.equal((await file).suggestedFilename(), "pasted-OCR-第1页." + format.toLowerCase());
	}
	await tab("模型管理");
	const builtin = page.locator(".ai-panel").filter({hasText:"PP-OCRv6 Medium"});
	await builtin.getByText("内置").waitFor();
	assert.equal(await builtin.getByRole("button").count(), 1);
	await builtin.getByRole("button", {name:/校\s*验/}).click();
	await page.getByText("模型校验通过").waitFor();
	assert.ok(requests.some(r => r.action === "verify" && r.id === "ppocr-v6"));
	const manager = page.getByRole("tabpanel", {name:"模型管理"});
	const ocrGroup = manager.getByText("OCR", {exact:true});
	const translationGroup = manager.getByText("翻译", {exact:true});
	const hy7 = manager.getByText("hy7", {exact:true});
	await ocrGroup.click();
	await builtin.waitFor({state:"hidden"});
	await hy7.waitFor();
	await ocrGroup.click();
	await translationGroup.click();
	await hy7.waitFor({state:"hidden"});
	await builtin.waitFor();
	await translationGroup.click();
	await hy7.waitFor();
	await page.getByText("可用 256 / 1024 MiB").waitFor();
	const save = button("保存设置");
	const idle = page.getByLabel("空闲释放", {exact:true});
	assert.ok(await save.isDisabled());
	await idle.fill("60");
	assert.ok(await save.isEnabled());
	await idle.fill("120");
	assert.ok(await save.isDisabled());
	await idle.fill("60");
	await button("保存设置").click();
	await page.getByText("推理设置已保存").waitFor();
	assert.equal(status.settings.idleSeconds, 60);
	await page.getByText("可用 256 / 1024 MiB").waitFor();
	assert.ok(await save.isDisabled());
	await page.getByLabel("GPU 层数说明").hover();
	await page.getByRole("tooltip").filter({hasText:"纯 CPU"}).waitFor();
	const list = manager.locator(".ai-runtimes");
	assert.equal(await list.count(), 0);
	assert.equal(await manager.getByText("空闲", {exact:true}).count(), 0);
	const card = id => manager.locator(".ai-panel").filter({has:page.getByText(id, {exact:true})}).filter({hasNot:page.getByText("已加载模型")});
	await card("hy7").getByRole("button", {name:"加载模型"}).click();
	await card("hy7").getByRole("button", {name:"取消加载"}).click();
	await page.getByText("已取消加载模型").waitFor();
	const loadingId = requests.find(r=>r.action==="load" && r.id==="hy7")?.requestId;
	assert.ok(loadingId && requests.some(r=>r.action==="cancel" && r.requestId===loadingId));
	finishLoad();
	await card("ocr").getByRole("button", {name:"加载模型"}).click();
	await list.getByText("ocr · CPU").waitFor();
	await card("hy18").getByRole("button", {name:"加载模型"}).click();
	await list.getByText("hy18 · CPU").waitFor();
	await tab("文本翻译");
	await list.waitFor({state:"hidden"});
	await choose("翻译模型", "hy18");
	await page.getByLabel("原文").fill("hold");
	await button("开始翻译").click();
	await button("取消推理").waitFor();
	await tab("图文识别");
	await button("开始识别").click();
	await page.getByRole("cell").filter({hasText:"3.00"}).waitFor();
	await tab("文本翻译");
	await button("取消推理").click();
	await button("取消推理").waitFor({state:"hidden"});
	const translationId = requests.find(r=>r.text==="hold")?.requestId;
	assert.ok(translationId && requests.some(r=>r.action==="cancel" && r.requestId===translationId));
	holdTranslation();
	await tab("模型管理");
	await card("ocr").getByRole("button", {name:"释放内存"}).click();
	await list.getByText("ocr · CPU").waitFor({state:"hidden"});
	await list.getByText("hy18 · CPU").waitFor();
	await button("全部释放").click();
	await list.waitFor({state:"hidden"});
	assert.deepEqual(status.runtimes, []);
	models[1].installed = false;
	await button("刷新状态").click();
	await card("hy7").getByRole("button",{name:"下载模型"}).click();
	const progress = card("hy7").locator(".ai-progress");
	await progress.getByText("下载中 50%").waitFor();
	await progress.hover();
	await page.getByRole("tooltip").filter({hasText:"model.gguf"}).getByText("1.0 MiB / 2.0 MiB").waitFor();
	assert.ok(await card("ocr").getByRole("button",{name:"加载模型"}).isEnabled());
	await tab("图文识别");
	assert.ok(await button("开始识别").isEnabled());
	await tab("模型管理");
	status.jobs[0].message = "校验 SHA-256";
	await button("刷新状态").click();
	await progress.getByText("校验中 50%").waitFor();
	assert.equal(await button("取消下载").count(), 0);
	status.jobs[0].error = "校验失败";
	await button("刷新状态").click();
	await card("hy7").getByText("校验失败").waitFor();
	await card("hy7").getByRole("button", {name:"重试下载"}).click();
	await progress.getByText("下载中 50%").waitFor();
	await button("取消下载").click();
	await card("hy7").getByRole("button",{name:"下载模型"}).waitFor();
	assert.ok(requests.some(x=>x.action==="cancel" && x.scope==="download" && x.id==="hy7"));
	models.forEach((model, i) => Object.assign(model, {installed:false, offline:i !== 0}));
	await button("刷新状态").click();
	await button("下载模型").nth(2).waitFor();
	assert.equal(await button("下载模型").count(), 3);
	assert.equal(await button("从本地安装").count(), 0);
	models.forEach(model => { model.installed = true; });
	// A fresh logged-in desktop document and a separate capture window share only the local origin.
	await page.reload();
	async function mount(target, ticket) {
		await target.evaluate(ticket => {
			window.superToolboxDesktop = !ticket;
			window.toolboxCapture = {ticket};
		}, ticket);
		await target.addScriptTag({type:"module", content:bundle.outputFiles.find(f => f.path.endsWith(".js")).text});
	}
	await mount(page, "");
	await page.getByLabel("原文").fill("preserve");
	const sender = await context.newPage();
	await sender.route("**/*", route => route.fulfill({contentType:"text/html", body:'<div id="root"></div>'}));
	await sender.goto(page.url());
	await mount(sender, "capture");
	await sender.getByRole("button", {name:"发送到 AI"}).click({timeout:5000});
	await page.getByText("截图.png").waitFor();
	await page.getByAltText("第 1 页预览").waitFor();
	assert.equal(requests.filter(x => x.action === "ocr").length, 4);
	await tab("文本翻译");
	assert.equal(await page.getByLabel("原文").inputValue(), "preserve");
	assert.deepEqual(errors, []);
	console.log("AI UI passed: responsive layout, comparison, PDF batches, Markdown, paste, table OCR, settings, concurrent inference, targeted cancellation, release, download progress/retry and screenshot handoff");
} finally {
	await browser.close();
}
