// From client/ with Playwright on NODE_PATH. No external database or user profile.
import { createServer } from "vite";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
const { chromium } = createRequire(import.meta.url)("playwright-core");
const server = await createServer({
	server: { host: "127.0.0.1", port: 0, open: false, hmr: false },
	logLevel: "error",
	plugins: [
		{
			name: "check",
			configureServer(s) {
				s.middlewares.use("/check.html", (_, res) => {
					res.setHeader("content-type", "text/html");
					res.end(
						'<html><head><link rel="icon" href="data:,"></head><body><div id="test"></div><script type="module" src="/check-ui.jsx"></script></body></html>',
					);
				});
			},
			resolveId(id) {
				if (id === "/check-ui.jsx") return process.cwd() + id;
			},
			load(id) {
				if (id.endsWith("/check-ui.jsx"))
					return `import React from "react";import {createRoot} from "react-dom/client";import {App} from "antd";import ScriptDialog from "/src/components/jsonEditor/ScriptDialog.tsx";
const rows=[{cells:["500","tea"]},{cells:["230",null]}];
const database={index:0,mode:"transform",fields:[{name:"price",type:"int"},{name:"dish",type:"varchar"}],rows,scope:new Set(rows),page:1,apply(){}};
createRoot(document.querySelector("#test")).render(<App><ScriptDialog source="" database={database} onClose={()=>{}}/></App>)`;
			},
		},
	],
});
let browser;
try {
	await server.listen();
	browser = await chromium.launch({ channel: "chrome", headless: true });
	const page = await browser.newPage({ viewport: { width: 1450, height: 900 } });
	page.setDefaultTimeout(20000);
	page.on("pageerror", (e) => console.log(String(e).slice(0, 180)));
	page.on("console", (m) => {
		if (m.type() === "error") console.log(m.text().slice(0, 160));
	});
	await page.goto(server.resolvedUrls.local[0] + "check.html");

	const editor = page.locator(".json-script-code .cm-content");
	const code = async (text) => {
		await editor.click();
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.insertText(text);
	};
	await code("const num=row.price;\nreturn num+1");
	const field = editor.getByText("price", { exact: true });
	await editor.getByText("num", {exact:true}).last().click();
	await editor.locator(".cm-script-reference").nth(1).waitFor();
	await field.hover();
	await page.locator(".cm-script-hover").waitFor();
	const tip = await page.locator(".cm-script-hover").innerText();
	assert(tip.includes("500"));
	const num = editor.getByText("num", { exact: true }).last();
	await num.click();
	await editor.locator(".cm-script-reference").nth(1).waitFor();
	await page.keyboard.press("F2");
	const input = page.getByPlaceholder("新变量名");
	await input.fill("rawRow");
	await input.press("Enter");
	await page.getByText(/不能重命名或覆盖预置变量/).waitFor();
	await input.fill("cost");
	await input.press("Enter");
	await input.waitFor({ state: "hidden" });
	assert((await editor.innerText()).includes("return cost+1"));
	await code('return dayjs("2026").add(1, "day")');
	await page.keyboard.press("ArrowLeft");
	await page.locator(".cm-script-signature strong").waitFor();
	assert.equal(await page.locator(".cm-script-signature strong").innerText(), "unit");
	await code("let a=1+2;\nlet b=3+4;\nreturn data+a+b");
	const lines = editor.locator(".cm-line");
	const start = await lines.first().boundingBox();
	const end = await lines.nth(1).boundingBox();
	const rect = await editor.getByText("let", { exact: true }).first().boundingBox();
	const w = rect.width / 3,
		left = rect.x;
	await page.mouse.move(left + 6 * w, start.y + start.height / 2);
	await page.mouse.down({ button: "middle" });
	await page.mouse.move(left + 9 * w, end.y + end.height / 2, { steps: 6 });
	await page.mouse.up({ button: "middle" });
	await page.keyboard.press("ControlOrMeta+Alt+l");
	await lines.nth(1).filter({ hasText: "3 + 4" }).waitFor();
	assert.equal((await lines.allTextContents()).join("\n"), "let a=1 + 2;\nlet b=3 + 4;\nreturn data+a+b");
	await page.keyboard.press("ControlOrMeta+z");
	assert.equal((await lines.allTextContents()).join("\n"), "let a=1+2;\nlet b=3+4;\nreturn data+a+b");
	// A two-line paste must distribute one replacement to each cursor.
	await page.mouse.move(left + 6 * w, start.y + start.height / 2);
	await page.mouse.down({ button: "middle" });
	await page.mouse.move(left + 9 * w, end.y + end.height / 2, { steps: 6 });
	await page.mouse.up({ button: "middle" });
	await editor.evaluate(element=>{
		const clipboardData=new DataTransfer();
		clipboardData.setData("text/plain","9\n8");
		element.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
	});
	await lines.nth(1).filter({hasText:"let b=8;"}).waitFor();
	assert.equal((await lines.allTextContents()).join("\n"),"let a=9;\nlet b=8;\nreturn data+a+b");
	await page.keyboard.press("ControlOrMeta+z");
	await editor.click({ button: "right" });
	await page.locator(".ant-dropdown:visible").getByText("运行", { exact: true }).click();
	await page.getByText(/转换成功/).waitFor();
	console.log("DB interaction passed");
} finally {
	await browser?.close();
	await server.close();
}
