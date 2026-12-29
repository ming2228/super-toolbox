// Run after building the server and Web. All Git operations use a disposable repository.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from "node:fs";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {startStandalone} from "../rust-server/tests/standalone.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const dir = realpathSync(mkdtempSync(join(tmpdir(), "git-web-")));
const repo = join(dir, "repo");
const env = {...process.env, GIT_CONFIG_GLOBAL:join(dir, "empty"), GIT_CONFIG_NOSYSTEM:"1",
	SUPER_TOOLBOX_TEST_BIN:fileURLToPath(new URL("../rust-server/target/package/super-toolbox-server", import.meta.url))};
for (const key of Object.keys(env)) if (key.startsWith("GIT_") && !["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"].includes(key)) delete env[key];
const git = (...args) => execFileSync("git", args, {cwd:repo, env, encoding:"utf8", stdio:"pipe"}).trim();
const write = (name, text) => writeFileSync(join(repo, name), text + "\n");
const password = randomUUID();
let service, browser;
try {
	execFileSync("git", ["init", "-b", "main", repo], {env, stdio:"pipe"});
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.invalid");
	write("conflict.txt", "base");
	git("add", ".");
	git("commit", "-m", "base");
	git("switch", "-c", "develop");
	write("conflict.txt", "incoming");
	write("other.txt", "staged");
	git("add", ".");
	git("commit", "-m", "incoming");
	git("switch", "main");
	write("conflict.txt", "local");
	git("commit", "-am", "local");
	const server = await startStandalone(dir, {env, password});
	service = server.service;
	const {base, request} = server;
	cpSync(process.env.GIT_UI_WEB || fileURLToPath(new URL("../app-client/dist/", import.meta.url)), join(dir, "web"), {recursive:true});
	const added = await (await request(base + "/git/repos", {method:"POST", headers:{"content-type":"application/json"}, body:JSON.stringify({path:repo})})).json();
	assert.equal(added.code, 200);
	browser = await chromium.launch({headless:true});
	const page = await browser.newPage({viewport:{width:1440, height:900}});
	page.setDefaultTimeout(10000);
	const login = await page.request.post(base + "/accounts/login", {data:{username:"root", password}});
	const {result} = await login.json();
	await page.addInitScript(({base, token}) => {
		if (location.origin === base) sessionStorage.setItem("super-toolbox:account-session:web:" + encodeURIComponent(base), token);
	}, {base, token:result.token});
	const button = name => page.getByRole("button", {name, exact:true});
	const text = name => page.getByText(name, {exact:true});
	const manage = async () => {
		await button("更多修改操作").click();
		await text("管理 Stash").last().click();
		await page.locator(".git-stash-list").waitFor();
	};
	const confirm = async action => {
		await text(action).click();
		await page.locator(".ant-modal-footer:visible").getByText(action, {exact:true}).click();
	};
	await page.goto(base + "/git?server=" + encodeURIComponent(base));
	await text("工作区干净").waitFor();
	await button("当前分支 main").click();
	await text("develop").first().click({button:"right"});
	await text("合并到当前分支（main）").click();
	await button("确认合并").click();
	await page.locator(".merge-column-theirs .merge-column-heading button").click();
	write("other.txt", "later edit");
	await button("保存并标记解决").click();
	await page.getByText(/已解决所有冲突，将提交全部 2 个已暂存文件/).waitFor();
	assert.equal(await page.getByRole("checkbox", {name:/选择 /}).count(), 0);
	await page.getByPlaceholder("搜索文件路径").fill("conflict");
	await page.getByPlaceholder("提交标题").fill("merge develop");
	const submit = page.getByRole("button", {name:"完成合并提交（2）"});
	const committed = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/commit") && r.request().method() === "POST");
	await submit.click();
	const resultPacket = await (await committed).json();
	assert.equal(resultPacket.code, 200, resultPacket.message);
	await text("已提交").waitFor();
	assert.equal(git("rev-parse", "HEAD^2"), git("rev-parse", "develop"));
	assert.equal(git("show", "HEAD:other.txt"), "staged");
	assert.equal(git("show", "HEAD:conflict.txt"), "incoming");
	assert.equal(git("diff", "--name-only"), "other.txt");
	console.log("merge OK");
	for (const value of ["first","second"]) {
		write("other.txt", value);
		git("stash", "push", "-m", value);
	}
	await manage();
	await confirm("删除记录");
	await text("共 1 条").waitFor();
	await text("删除记录").click();
	await page.locator(".ant-modal-footer:visible button").first().click();
	await text("共 1 条").waitFor();
	assert.ok(git("stash", "list"));
	await page.route("**/stash/drop*", route => route.fulfill({json:{success:false,code:409,message:"删除失败",result:null}}), {times:1});
	await confirm("删除记录");
	await text("删除失败").waitFor();
	await text("共 1 条").waitFor();
	await page.route("**/stash/pop*", route => route.fulfill({json:{success:true,code:200,message:"success",result:{status:"kept",message:"记录仍保留"}}}), {times:1});
	await confirm("恢复并移除记录");
	await text("记录仍保留").waitFor();
	await text("共 1 条").waitFor();
	await confirm("恢复并移除记录");
	await page.locator(".git-stash").waitFor({state:"detached"});
	assert.equal(git("stash", "list"), "");
	assert.equal(git("diff", "--name-only"), "other.txt");
	git("stash", "push");
	await manage();
	await confirm("恢复并保留记录");
	await text("共 1 条").waitFor();
	await page.getByText(/已恢复修改，原记录已保留/).waitFor();
	await confirm("删除记录");
	await page.locator(".git-stash").waitFor({state:"detached"});
	assert.equal(git("stash", "list"), "");
	console.log("stash OK");
} finally {
	await browser?.close();
	if (service && service.exitCode === null) {
		const done = once(service, "exit");
		service.kill();
		await done;
	}
	rmSync(dir, {recursive:true, force:true});
}
