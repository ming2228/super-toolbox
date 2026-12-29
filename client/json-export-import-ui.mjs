// Run with Playwright on NODE_PATH and Chrome installed. All REST calls are intercepted.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

const {chromium} = createRequire(import.meta.url)("playwright");
const bundle = await build({
	stdin: {resolveDir:fileURLToPath(new URL(".", import.meta.url)), loader:"tsx", contents:`
		import {useState, useEffect} from "react";
		import {createRoot} from "react-dom/client";
		import {App} from "antd";
		import {MemoryRouter, Link, useLocation} from "react-router-dom";
		import {KeepAliveActiveContext} from "./src/layout/keepAliveActive.ts";
		import DatabaseExportButton from "./src/components/DatabaseExportButton.tsx";
		import {DatabaseExportQueue} from "./src/components/databaseExportQueue.ts";
		import {LoopExportButton} from "./src/components/httpClient/LoopExportButton.tsx";
		import JsonEditorPage from "./src/pages/JsonEditorPage.tsx";
		import {JsonExportProvider} from "./src/utils/useJsonExportImport.ts";

		const queue = new DatabaseExportQueue(async () => "saved");
		// Seed a finished export, keeping the real queue's file actions and subscriptions.
		queue.snapshot().push({id:1,filename:"rows.json",sql:"SELECT 1",rows:1,stage:"success",
			file:{format:"json",recordId:42,blob:new Blob(['[{"source":"database"}]'])}});
		function Pages() {
			const editor = useLocation().pathname === "/json-editor";
			const [visited,setVisited] = useState(false);
			useEffect(() => { if (editor) setVisited(true); }, [editor]);
			return <>
				<Link to="/exports">返回导出</Link>
				<Link to="/json-editor">打开编辑器</Link>
				<KeepAliveActiveContext.Provider value={!editor}>
					<div hidden={editor}>
						<DatabaseExportButton queue={queue}/>
						<LoopExportButton runId="demo" completed={1} onImported={() => document.body.dataset.imported="yes"}/>
					</div>
				</KeepAliveActiveContext.Provider>
				<KeepAliveActiveContext.Provider value={editor}>
					<div hidden={!editor}>{(editor || visited) && <JsonEditorPage/>}</div>
				</KeepAliveActiveContext.Provider>
			</>;
		}
		createRoot(document.getElementById("root")).render(<App><MemoryRouter initialEntries={[location.hash === "#cold" ? "/exports" : "/json-editor"]}>
			<JsonExportProvider allowed={true}><Pages/></JsonExportProvider>
		</MemoryRouter></App>);
	`},
	plugins:[{name:"editor-fixture",setup(builder) {
		builder.onLoad({filter:/JsonEditorPanel\.tsx$/}, () => ({loader:"tsx",contents:`
			export default function Panel({fileName,initialContent,onChange}) {
				return <><pre data-file={fileName}>{initialContent}</pre>
					<button onClick={() => onChange('{"draft":true}')}>编辑草稿</button></>;
			}
		`}));
	}}],
	bundle:true, write:false, jsx:"automatic", format:"esm", outdir:"out", define:{"process.env.NODE_ENV":'"production"'}
});

const browser = await chromium.launch({channel:"chrome",headless:true});
try {
	const page = await browser.newPage();
	page.setDefaultTimeout(5000);
	const errors = [];
	page.on("pageerror", e => errors.push(e.message));
	const reveals = [], downloads = [];
	page.on("download", download => downloads.push(download.suggestedFilename()));
	const files = [{id:"old",name:"rows.json",json_text:'{"old":true}',update_at:1}];
	let activeFileId = "old", attempts = 0;
	const reading = Promise.withResolvers(), saving = Promise.withResolvers();
	const creating = Promise.withResolvers(), restoring = Promise.withResolvers();
	await page.route("**/*", async route => {
		const request = route.request(), path = new URL(request.url()).pathname;
		const reply = json => route.fulfill({json});
		if (path === "/") return route.fulfill({contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><div id="root"></div>'});
		if (path === "/databaseManager/localExport/reveal" || path === "/appDownloads/reveal") {
			reveals.push([path, request.method(), request.postDataJSON()]);
			return reply({success:true, code:200, message:"success", result:null});
		}
		if (path.endsWith("/loop/runs/demo/results")) return reply({runId:"demo",total:1,gaps:[]});
		if (path.endsWith("/loop/runs/demo/results/1")) {
			await reading.promise;
			return reply({iteration:1,state:"finished",response:{body:'{"source":"loop"}'}});
		}
		if (path.endsWith("/jsonEditor/active")) {
			if (request.method() === "PUT") activeFileId = request.postDataJSON().activeFileId;
			return reply({activeFileId});
		}
		if (path.endsWith("/jsonEditor/files")) {
			if (request.method() === "GET" && attempts === 5) await restoring.promise;
			if (request.method() === "GET") return reply(files.map(({id,name,update_at}) => ({id,name,update_at})));
			if (request.method() === "POST") {
				if (++attempts === 1) return reply({success:false,code:500,message:"模拟创建失败"});
				if (attempts === 3) await saving.promise;
				if (attempts === 5) await creating.promise;
				const file = {...request.postDataJSON(),update_at:attempts};
				files.push(file);
				return reply(file);
			}
		}
		const file = files.find(f => path.endsWith("/jsonEditor/files/" + f.id));
		if (file && request.method() === "GET") return reply(file);
		if (file && request.method() === "PUT") return reply(Object.assign(file,request.postDataJSON()));
		errors.push(request.method() + " " + path);
		return route.abort();
	});
	async function mount(hash = "", host = "127.0.0.1", desktop = false, server = "") {
		await page.goto("http://" + host + ":18081/" + hash);
		await page.evaluate(({desktop, server}) => {
			if (desktop) window.superToolboxDesktop = true;
			sessionStorage.clear();
			if (server) {
				sessionStorage.setItem("super-toolbox:web-server", server);
				sessionStorage.setItem("super-toolbox:account-session:web:" + encodeURIComponent(server), "fixture");
			}
		}, {desktop, server});
		for (const file of bundle.outputFiles) {
			if (file.path.endsWith(".js")) await page.addScriptTag({type:"module",content:file.text});
			else if (file.path.endsWith(".css")) await page.addStyleTag({content:file.text});
		}
	}
	const button = name => page.getByRole("button",{name});
	const openExports = () => page.getByText("返回导出").click();
	const importButton = button("导入 JSON 编辑器");
	async function checkEditor(name, content) {
		const panel = page.locator('pre[data-file="' + name + '"]');
		await panel.waitFor();
		assert.deepEqual(JSON.parse(await panel.textContent()),content);
		assert.equal(files.find(f => f.id === activeFileId)?.name,name);
	}
	const viewButton = button("查看文件");
	for (const [host, desktop, server, visible] of [
		["tools.example.org", false, "", false],
		["127.0.0.1", false, "https://tools.example.org", false],
		["tools.example.org", false, "http://127.0.0.1:18081", false],
		["127.0.0.1", false, "", true],
		["localhost", true, "", true]
	]) {
		await page.goto("about:blank");
		await mount("#cold", host, desktop, server);
		await button("导出任务").click();
		await page.locator(".database-export-name").waitFor();
		assert.equal(await viewButton.count(), Number(visible), host + " view " + server);
		assert.equal(await importButton.count(), Number(visible), host + " database " + server);
		if (visible) {
			const path = desktop ? "/appDownloads/reveal" : "/databaseManager/localExport/reveal";
			const revealed = page.waitForResponse("**" + path);
			await viewButton.click();
			await revealed;
			assert.deepEqual(reveals.pop(), [path, "POST", {id:42}]);
		}
		await button("导出任务").click();
		await page.locator(".database-export-list").waitFor({state:"hidden"});
		await button("导出结果").click();
		assert.equal(await importButton.count(),0);
		await page.getByText("JSON",{exact:true}).click();
		await button("导出 .json").waitFor();
		assert.equal(await importButton.count(), Number(visible), host + " loop " + server);
	}
	assert.deepEqual(downloads,[]);
	assert.deepEqual(reveals,[]);
	await page.goto("about:blank");
	await mount();
	await checkEditor("rows.json",{old:true});
	await button("编辑草稿").click();
	await openExports();
	await button("导出任务").click();
	await importButton.click();
	await page.getByText("模拟创建失败").waitFor();
	assert.equal(files.length,1);
	await importButton.click();
	await checkEditor("rows (1).json",[{source:"database"}]);
	await page.locator(".database-export-list").waitFor({state:"hidden"});
	const selection = page.waitForResponse(r => r.url().endsWith("/jsonEditor/active") && r.request().method() === "PUT");
	await page.locator(".json-editor-file-item").getByText("rows.json",{exact:true}).click();
	await selection;
	await checkEditor("rows.json",{draft:true});
	assert.equal(files[0].json_text,'{"draft":true}');

	await openExports();
	await button("导出结果").click();
	assert.equal(await importButton.count(),0);
	await page.getByText("JSON",{exact:true}).click();
	const pendingRead = page.waitForRequest("**/loop/runs/demo/results/1?bodyOnly=1");
	await importButton.click();
	const loading = page.locator(".ant-modal-footer .ant-btn-loading");
	await loading.nth(1).waitFor();
	const read = await pendingRead;
	await button("取消导出").click();
	reading.resolve();
	assert.equal(await read.response(),null);
	await page.getByRole("dialog").waitFor({state:"hidden"});
	assert.equal(attempts,2);
	await button("导出结果").click();
	await importButton.click();
	await page.getByText("导入中",{exact:true}).waitFor();
	assert.equal(await loading.count(),2);
	assert.ok(await button("取消导出").isDisabled());
	saving.resolve();
	await checkEditor("http-loop-demo-1.json",[{source:"loop"}]);
	await page.getByRole("dialog").waitFor({state:"hidden"});
	assert.equal(await page.locator("body").getAttribute("data-imported"),"yes");
	assert.equal(files.length,3);
	assert.equal(attempts,3);

	// A fresh app may have no cached editor and no persisted selection for the new file.
	await page.goto("about:blank");
	await mount("#cold");
	await button("导出任务").click();
	assert.equal(await page.locator(".json-editor-page").count(),0);
	await importButton.click();
	await checkEditor("rows (2).json",[{source:"database"}]);
	assert.equal(attempts,4);
	// Navigate while the POST is pending, then finish it before the initial GET.
	await page.goto("about:blank");
	await mount("#cold");
	await button("导出任务").click();
	const posting = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/jsonEditor/files"));
	await importButton.click();
	await posting;
	const listing = page.waitForRequest("**/jsonEditor/files");
	await page.getByText("打开编辑器").click();
	await listing;
	creating.resolve();
	await page.locator('pre[data-file="rows (3).json"]').waitFor();
	restoring.resolve();
	await checkEditor("rows (3).json",[{source:"database"}]);
	assert.deepEqual(errors,[]);
	console.log("JSON export import UI passed");
} finally {
	await browser.close();
}
