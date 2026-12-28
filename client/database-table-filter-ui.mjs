// Run with Playwright on NODE_PATH and Chrome installed. No live database is used.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {build} from "esbuild";

const {chromium} = createRequire(import.meta.url)("playwright");
const bundle = await build({
	stdin: {resolveDir: fileURLToPath(new URL(".", import.meta.url)), loader: "tsx", contents: `
		import {createRoot} from "react-dom/client";
		import {App} from "antd";
		import Workspace from "./src/components/DatabaseTableWorkspace.tsx";
		import "./src/pages/DatabaseManagerPage.css";
		createRoot(document.getElementById("root")).render(<App><Workspace
			profile={{name:"test",settings:{readOnly:true,transaction:location.hash.slice(1)}}}
			target={{connectionId:"test",database:"fixture",table:"items"}}
			session="test" revisionKey={1} onPending={()=>{}} onDdl={()=>{}} /></App>);
	`},
	bundle:true, write:false, jsx:"automatic", format:"esm", outdir:"out", define:{"process.env.NODE_ENV":'"production"'}
});
const browser = await chromium.launch({channel:"chrome",headless:true});
try {
	for (const mode of ["auto", "manual"]) {
		const page = await browser.newPage({permissions:["clipboard-read", "clipboard-write"]});
		page.setDefaultTimeout(5000);
		const requests = [], errors = [];
		let delay;
		page.on("pageerror", e => errors.push(e.message));
		await page.route("**/*", async route => {
			const request = route.request();
			const url = new URL(request.url());
			if (url.pathname === "/") return route.fulfill({contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><div id="root"></div>'});
			if (url.pathname.endsWith("/schema")) return route.fulfill({json:{
				type:"table",primaryKey:["name"],columns:[{name:"name",type:"varchar(30)",dataType:"varchar",writable:true}]
			}});
			if (!url.pathname.includes("/rows")) return route.fulfill({json:[]});
			const n = Number(url.searchParams.get("page"));
			const where = request.postDataJSON()?.where;
			requests.push([n,where]);
			if (delay) {
				const wait = delay;
				delay = undefined;
				await wait;
			}
			const label = where ? "filtered-" + n : "page-" + n;
			await route.fulfill({json:{rows:[{key:[label],cells:[label]}],hasNext:n===1}});
		});
		await page.goto("http://127.0.0.1:18081/#" + mode);
		for (const file of bundle.outputFiles) {
			if (file.path.endsWith(".js")) await page.addScriptTag({type:"module",content:file.text});
			else if (file.path.endsWith(".css")) await page.addStyleTag({content:file.text});
		}
		const button = name => page.getByRole("button",{name});
		const reset = button(/重\s*置/), query = button(/查\s*询/), add = button(/添加条件$/);
		const value = page.getByPlaceholder("输入筛选值");
		const first = page.getByText("page-1",{exact:true}).first();
		await first.waitFor();
		assert.equal(await value.count(),0);
		assert.ok(await query.isDisabled());
		await button("下一页").click();
		await page.getByText("page-2",{exact:true}).first().waitFor();
		await reset.click();
		await first.waitFor();
		assert.deepEqual(requests.at(-1),[1,undefined]);
		await add.click();
		assert.ok(await query.isDisabled());
		await value.press("Enter");
		assert.equal(requests.length,3);
		await value.fill("abc");
		await query.click();
		await page.getByText("filtered-1",{exact:true}).first().waitFor();
		const contains = {column:"name",op:"contains",values:["abc"]};
		assert.deepEqual(requests.at(-1),[1,{mode:"all",conditions:[contains]}]);
		await button("删除条件 1").click();
		await first.waitFor();
		assert.equal(await value.count(),0);
		assert.ok(await query.isDisabled());
		await add.click();
		await value.fill("draft");
		const pending = Promise.withResolvers();
		delay = pending.promise;
		const start = page.waitForRequest("**/rows?*");
		await reset.click();
		await start;
		assert.equal(await value.count(),0);
		assert.ok(await reset.isEnabled());
		await reset.click();
		pending.resolve();
		await page.waitForFunction(() => !document.querySelector(".database-filter button").disabled);
		await first.waitFor();
		assert.deepEqual(requests.slice(4),[[1,undefined],[1,undefined],[1,undefined]]);

		// Compose an AND group with an independent OR, and preview the draft without querying.
		await add.click();
		await value.fill("abc");
		await button("添加条件组").click();
		const group = page.locator(".database-filter-group");
		const choose = async (control, label) => {
			await control.click();
			// Navigate the virtualized menu without relying on option ordering.
			for (let i = 0; i < 20; i++) {
				const active = await control.evaluate(input =>
					document.getElementById(input.getAttribute("aria-activedescendant"))?.getAttribute("aria-label"));
				if (active === label) return control.press("Enter");
				await control.press("ArrowDown");
			}
			assert.fail("未找到选项 " + label);
		};
		const relation = page.getByRole("combobox",{name:"条件关系"});
		const comparison = group.getByRole("combobox",{name:"比较方式"});
		const multi = group.getByLabel("多值筛选");
		await choose(relation,"或 OR");
		await choose(comparison,"属于 (IN)");
		assert.ok(await query.isDisabled());
		await page.evaluate(() => navigator.clipboard.writeText("a\nb"));
		await multi.press("ControlOrMeta+v");
		await group.getByRole("button",{name:/添加条件$/}).click();
		await choose(comparison.last(),"不属于 (NOT IN)");
		await multi.last().fill("x,y");
		await choose(relation.last(),"或 OR");
		await choose(relation.first(),"且 AND");
		await button("SQL 预览").click();
		const preview = page.locator(".database-filter-preview pre");
		const sql = await preview.innerText();
		assert.equal(sql, "WHERE LOCATE('abc', CAST(`name` AS CHAR)) > 0 AND (`name` IN ('a', 'b') OR `name` NOT IN ('x', 'y'))");
		await button("复制 SQL").click();
		await page.waitForFunction(async expected => await navigator.clipboard.readText() === expected, sql);
		await group.getByRole("button",{name:/添加条件组$/}).click();
		assert.equal(await group.count(),2);
		assert.ok(await query.isDisabled());
		assert.ok(await button("复制 SQL").isDisabled());
		await group.first().getByRole("button",{name:/删除条件组/}).click();
		assert.equal(await group.count(),1);
		assert.equal(await preview.innerText(),sql);
		assert.equal(requests.length,7);
		await query.click();
		await page.getByText("filtered-1",{exact:true}).first().waitFor();
		const where = {mode:"all",conditions:[contains,{join:"and",mode:"all",conditions:[
			{column:"name",op:"in",values:["a","b"]},
			{join:"or",column:"name",op:"notIn",values:["x","y"]}
		]}]};
		assert.deepEqual(requests.at(-1),[1,where]);
		await button("下一页").click();
		await page.getByText("filtered-2",{exact:true}).first().waitFor();
		assert.deepEqual(requests.at(-1),[2,where]);
		await reset.click();
		await first.waitFor();
		assert.deepEqual(requests.at(-1),[1,undefined]);
		assert.equal(await group.count(),0);
		assert.equal(await value.count(),0);
		assert.ok(await query.isDisabled());
		assert.equal(await preview.count(),0);
		await add.click();
		const op = page.getByRole("combobox",{name:"比较方式"});
		await choose(op,"介于（含）");
		await page.getByPlaceholder("起始值").fill("1");
		await page.getByPlaceholder("结束值").fill("9");
		await choose(op,"等于");
		await value.fill("3");
		await choose(op,"属于 (IN)");
		await button("SQL 预览").click();
		assert.equal(await preview.innerText(),"WHERE `name` IN ('3')");
		assert.deepEqual(errors,[]);
		console.log(mode, "passed", requests.length, "requests");
		await page.close();
	}
} finally {
	await browser.close();
}
