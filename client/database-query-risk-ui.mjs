// Run with Playwright on NODE_PATH and Chrome installed. All HTTP requests are intercepted.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

const {chromium} = createRequire(import.meta.url)("playwright");
const sql = "DELETE FROM t WHERE id > 0; DROP TABLE logs";
const bundle = await build({
	stdin: {resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "tsx", contents: `
		import {createRoot} from "react-dom/client";
		import {App} from "antd";
		import Console from "./src/components/DatabaseQueryConsole.tsx";
		const root = createRoot(document.getElementById("root"));
		const noop = () => {};
		window.render = updateAt => root.render(<App><Console profile={{id:"local", name:"test", updateAt}}
			session="test" initialDatabase="fixture" initialSql={${JSON.stringify(sql)}} console={{}}
			onPending={noop} onDraftChange={noop} onRetryDraft={noop} onDdl={noop} /></App>);
		window.render(1);
	`},
	bundle: true, write: false, jsx: "automatic", format: "esm", outdir: "out", define: {"process.env.NODE_ENV": '"production"'}
});
const browser = await chromium.launch({channel: "chrome", headless: true});
try {
	const page = await browser.newPage();
	page.setDefaultTimeout(4500);
	const queries = [], checks = [], errors = [];
	page.on("pageerror", e => errors.push(e.message));
	const medium = {statement: 1, level:"medium", action:"DELETE", table:"t", reason:"条件删除", count:11,
		sql:sql.split(";")[0], preview:{columns:["id","name"], rows:[["42","预览样例"]]}};
	const high = {statement: 2, level:"high", action:"DROP", table:"logs", reason:"删除表", confirmation:"logs", sql:"DROP TABLE logs"};
	let preflight = () => ({ticket:"fixture", statementCount:2, risks:[medium, high]});
	await page.route("**/*", async route => {
		const req = route.request(), path = new URL(req.url()).pathname;
		if (path === "/") return route.fulfill({contentType:"text/html", body:'<!doctype html><meta charset="utf-8"><div id="root"></div>'});
		let json = [];
		if (path.endsWith("/databases")) json = {databases:["fixture"]};
		if (path.endsWith("/query/preflight")) {
			checks.push(req.postDataJSON());
			json = await preflight();
		}
		if (path.endsWith("/query")) {
			queries.push(req.postDataJSON());
			json = {state:"done", stopped:true};
		}
		return route.fulfill({json});
	});
	await page.goto("http://127.0.0.1:18081/");
	for (const file of bundle.outputFiles) {
		if (file.path.endsWith(".js")) await page.addScriptTag({type:"module", content:file.text});
		else if (file.path.endsWith(".css")) await page.addStyleTag({content:file.text});
	}
	const run = page.locator(".database-console-toolbar").getByRole("button", {name:/执\s*行/});
	const dialog = page.getByRole("dialog");
	const input = dialog.getByRole("textbox");
	const submit = dialog.getByRole("button", {name:/执行全部/});
	const editor = page.locator(".cm-content");
	await editor.waitFor();
	await run.click();
	await input.waitFor();
	await page.waitForFunction(() => document.activeElement.textContent.replace(/\s/g,"") === "取消");
	assert.ok(await submit.isDisabled());
	assert.equal(await dialog.getByText("预览样例").isVisible(), false);
	await dialog.locator("summary").click();
	await dialog.getByText("预览样例").waitFor();
	await input.fill("wrong");
	assert.ok(await submit.isDisabled());
	await input.press("Escape");
	await dialog.waitFor({state:"hidden"});
	assert.deepEqual(queries, []);
	await run.click();
	await input.fill("logs");
	await page.evaluate(() => window.render(2));
	await dialog.waitFor({state:"hidden"});
	assert.deepEqual(queries, []);
	await run.click();
	await input.fill("logs");
	await submit.click();
	await dialog.waitFor({state:"hidden"});
	assert.equal(queries.length,1);
	assert.deepEqual(checks[2], {session:"test", sql, database:"fixture"});
	assert.deepEqual(queries[0].confirmations, ["logs"]);
	assert.equal(queries[0].riskTicket,"fixture");
	assert.equal(queries[0].sql,sql);
	for (const key of ["ArrowRight", "x"]) {
		const delay = Promise.withResolvers();
		preflight = () => delay.promise;
		const checked = page.waitForRequest("**/query/preflight");
		await editor.press("Control+Home");
		await editor.press("Control+Shift+End");
		await editor.press("Control+Enter");
		await checked;
		await editor.press(key);
		delay.resolve({ticket:"", statementCount:1, risks:[]});
		await page.locator(".database-console-toolbar button.ant-btn-primary:not(.ant-btn-loading)").waitFor();
	}
	preflight = () => ({code:400, success:false, message:"模拟失败"});
	await run.click();
	await page.getByText(/模拟失败/).waitFor();
	assert.equal(queries.length,1);
	async function enterSql(text) {
		await editor.press("Control+a");
		await page.keyboard.insertText(text);
		await run.click();
	}
	preflight = () => ({ticket:"zero", statementCount:1, risks:[{...medium, level:"low", count:0}]});
	await enterSql(medium.sql);
	await page.getByText(/预计匹配 0 行，未执行/).waitFor();
	assert.equal(queries.length,1);
	preflight = () => ({ticket:"moderate", statementCount:1, risks:[medium]});
	await run.click();
	await dialog.getByRole("button", {name:"继续执行"}).click();
	await dialog.waitFor({state:"hidden"});
	assert.equal(queries.length,2);
	assert.deepEqual(queries[1].confirmations, []);
	assert.equal(queries[1].riskTicket, "moderate");
	for (const [text, ticket] of [[medium.sql, "small"], ["SELECT 1", ""]]) {
		preflight = () => ({ticket, statementCount:1, risks:ticket ? [{...medium, level:"low", count:10}] : []});
		const sent = page.waitForResponse("**/query");
		await enterSql(text);
		await sent;
		assert.equal(queries.at(-1).sql, text);
		assert.equal(queries.at(-1).riskTicket, ticket);
		assert.deepEqual(queries.at(-1).confirmations, []);
	}
	assert.equal(queries.length,4);
	assert.deepEqual(errors, []);
	console.log("SQL console interaction passed", {preflights:checks.length, queries:queries.length});
} finally {
	await browser.close();
}
