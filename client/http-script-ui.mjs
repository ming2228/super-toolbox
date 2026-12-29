// NODE_PATH must contain Playwright. Use a production Vite build of the actual
// operation and assertion editors, serving only their static assets in Chrome.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {build} from "vite";
import react from "@vitejs/plugin-react";

const {chromium} = createRequire(import.meta.url)("playwright");
const root = fileURLToPath(new URL(".", import.meta.url));
const input = root + "script-fixture.tsx";
const {output} = await build({
	root, configFile: false, logLevel: "error",
	plugins: [react(), {
		name: "editor-test",
		resolveId(id) { if (id === input) return id; },
		load(id) {
			if (id === input) return `
				import {useState} from "react";
				import {createRoot} from "react-dom/client";
				import {OpsEditor, AssertionEditor} from "./src/components/httpClient/OpsPanel.tsx";
				function Test() {
					const [ops, setOps] = useState([{type:"script", code:""}]);
					const [assertions, setAssertions] = useState([{type:"script", code:""}]);
					return <>
						<OpsEditor ops={ops} onChange={setOps} requests={[]} phase="pre" varNames={['token']}/>
						<AssertionEditor assertions={assertions} onChange={setAssertions}/>
					</>;
				}
				createRoot(document.getElementById("root")).render(<Test/>);
			`;
		}
	}],
	build: {write: false, rollupOptions: {input}},
	worker: {format: "es"}
});
const entry = output.find(file => file.isEntry);
const browser = await chromium.launch({channel: "chrome", headless: true});
try {
	for (const app of [true, false]) {
		const page = await browser.newPage();
		const origin = app ? "http://127.0.0.1" : "https://remote.invalid";
		page.setDefaultTimeout(7000);
		const errors = [], requests = [];
		page.on("pageerror", err => errors.push(err.message));
		await page.route("**/*", route => {
			const url = route.request().url();
			if (url === origin + "/") return route.fulfill({contentType: "text/html", body:
				`<!doctype html><meta charset="utf-8"><div id="root"></div><script>window.superToolboxDesktop=${app}</script><script type="module" src="/${entry.fileName}"></script>`});
			const file = output.find(f => url === origin + "/" + f.fileName);
			if (file && route.request().method() === "GET") {
				requests.push(file.fileName);
				return route.fulfill({contentType: "text/javascript", body: file.code ?? file.source});
			}
			errors.push(url);
			return route.abort();
		});
		await page.goto(origin);
		const pre = page.locator("textarea").first();
		await pre.waitFor();
		const workers = () => requests.filter(name => name.includes("httpScript.worker"));
		assert.equal(workers().length, 0);
		await pre.fill('fetch("/must-never-run");\nconst x = ;');
		await page.getByText(/第 2 行，第 11 列/).waitFor();
		await page.getByText("定位", {exact: true}).click();
		assert.equal(await pre.evaluate(area => area.value[area.selectionStart]), ";");
		await pre.fill("await pm.sendRequest({}); pm.response;");
		await page.getByText(/前置脚本中 pm.response 不可用.*1 处请求调用/).waitFor();
		await page.locator(".ant-select").filter({hasText: "插入变量"}).getByRole("combobox").click();
		await page.getByText("token", {exact: true}).last().click();
		await page.getByText(/读取变量 token/).waitFor();
		assert.match(await pre.inputValue(), /pm.environment.get\("token"\)/);
		const assertion = page.locator("textarea").last();
		await assertion.fill('pm.test("ok", () => pm.response.code === 200)');
		await page.getByText(/1 处断言/).waitFor();
		assert.equal(workers().length, 1);
		assert.deepEqual(errors, []);
		console.log(app ? "App" : "remote Web", "passed", requests);
		await page.close();
	}
} finally {
	await browser.close();
}
