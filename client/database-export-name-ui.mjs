// Run with Playwright on NODE_PATH and Chrome installed. Fake HTTP and capture the export queue input.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

const {chromium} = createRequire(import.meta.url)("playwright");
const statements = ["SELECT COUNT(*) FROM `db`.`Orders` o", "SELECT a.id FROM a JOIN b USING(id)", "SELECT 1",
	"SELECT COUNT(*) FROM data$log", "SELECT COUNT(*) FROM 2020logs"];
const sql = statements.join("; ");
const bundle = await build({
	stdin: {resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "tsx", contents: `
		import {createRoot} from "react-dom/client";
		import {App} from "antd";
		import Console from "./src/components/DatabaseQueryConsole.tsx";
		import Workspace from "./src/components/DatabaseTableWorkspace.tsx";
		import {DatabaseExportContext} from "./src/components/databaseExportQueue.ts";
		import "./src/pages/DatabaseManagerPage.css";
		const noop = () => {};
		const profile = {id:"local",name:"test",settings:{readOnly:true,transaction:"auto"}};
		window.files = [];
		const queue = {start: (target, options, file) => window.files.push([target.input.sql ?? target.input.table, file])};
		createRoot(document.getElementById("root")).render(<App className="database-workspace-pane" style={{height:"96vh"}}><DatabaseExportContext.Provider value={queue}>
			{location.hash === "#table" ? <Workspace profile={profile} session="test" revisionKey={1}
				target={{connectionId:"local",database:"db",table:"items"}} onPending={noop} onDdl={noop} />
				: <Console profile={profile} session="test" initialDatabase="db" initialSql={${JSON.stringify(sql)}} console={{}}
					onPending={noop} onDraftChange={noop} onRetryDraft={noop} onDdl={noop} />}
		</DatabaseExportContext.Provider></App>);
	`},
	bundle:true, write:false, jsx:"automatic", format:"esm", outdir:"out", define:{"process.env.NODE_ENV":'"production"'}
});
const browser = await chromium.launch({channel:"chrome",headless:true});
try {
	for (const mode of ["query", "table"]) {
		const page = await browser.newPage();
		page.setDefaultTimeout(5000);
		const errors = [], queries = [];
		page.on("pageerror", e => errors.push(e.message));
		await page.route("**/*", async route => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			if (path === "/") return route.fulfill({contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><div id="root"></div>'});
			let json = [];
			if (path.endsWith("/databases")) json = {databases:["db"]};
			if (path.endsWith("/schema")) json = {type:"table",primaryKey:["id"],columns:[{name:"id",type:"int",dataType:"int"}]};
			if (path.endsWith("/rows")) json = {rows:[{key:["1"],cells:["1"]}],hasNext:false};
			if (path.endsWith("/query/preflight")) json = {ticket:"",statementCount:statements.length,risks:[]};
			if (path.endsWith("/query")) {
				queries.push(request.postDataJSON().sql);
				json = {state:"running", retained:true};
			}
			if (path.endsWith("/query/control")) json = {state:"done",result:{batchId:"batch",elapsedMs:3,pendingTransaction:false,
				results:statements.map((sql, i) => ({statement:i+1,part:1,summary:"1 row",sql,replayToken:"test",refreshable:true,
					columns:["id"],rows:[["1"]],columnSources:i===1 ? [{database:"db",table:"a",column:"id"}] : [null]}))}};
			await route.fulfill({json});
		});
		await page.goto("http://127.0.0.1:18081/#" + mode);
		for (const file of bundle.outputFiles) {
			if (file.path.endsWith(".js")) await page.addScriptTag({type:"module",content:file.text});
			else if (file.path.endsWith(".css")) await page.addStyleTag({content:file.text});
		}
		const runExport = async (expected, format = "xlsx", custom) => {
			await page.getByRole("button",{name:"导出数据"}).click();
			const dialog = page.getByRole("dialog");
			const name = dialog.getByLabel("文件名");
			assert.equal(await name.inputValue(), expected);
			if (custom) await name.fill(custom);
			if (format !== "xlsx") {
				await dialog.locator(".ant-select").first().click();
				await page.locator(".ant-select-item-option").filter({hasText:"." + format}).click();
			}
			assert.equal(await name.inputValue(), custom ?? expected);
			await dialog.getByRole("button",{name:"开始导出"}).click();
			await dialog.waitFor({state:"hidden"});
		};
		if (mode === "query") {
			await page.locator(".database-console-toolbar").getByRole("button",{name:/执\s*行/}).click();
			const tab = n => page.getByRole("tab",{name:new RegExp("结果 " + n)});
			await tab(1).waitFor();
			assert.deepEqual(queries, [sql]);
			await page.locator(".cm-content").press("Control+a");
			await page.keyboard.insertText("SELECT * FROM changed");
			await page.locator(".cm-content").getByText("changed",{exact:false}).first().waitFor();
			await runExport("Orders");
			await runExport("Orders", "json", "自选");
			await tab(2).click();
			await runExport("查询结果-2", "csv");
			await tab(3).click();
			await runExport("查询结果-3");
			await tab(4).click();
			await runExport("data$log", "csv");
			await tab(5).click();
			await runExport("2020logs", "json");
			assert.deepEqual(await page.evaluate(() => window.files), [[statements[0],"Orders.xlsx"],[statements[0],"自选.json"],
				[statements[1],"查询结果-2.csv"],[statements[2],"查询结果-3.xlsx"],
				[statements[3],"data$log.csv"],[statements[4],"2020logs.json"]]);
		} else {
			await runExport("items");
			assert.deepEqual(await page.evaluate(() => window.files), [["items","items.xlsx"]]);
		}
		assert.deepEqual(errors, []);
		console.log(mode, "export names passed");
		await page.close();
	}
} finally {
	await browser.close();
}
