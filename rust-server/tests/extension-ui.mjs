// Run explicitly after building the Rust binary and Web bundle. Downloads one
// portable Git from the release feed into a disposable service workspace.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {access, cp, mkdir, mkdtemp, realpath, rm, writeFile} from "node:fs/promises";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startStandalone} from "./standalone.mjs";

const {chromium} = createRequire(import.meta.url)("playwright");
const dir = await realpath(await mkdtemp(join(tmpdir(), "extension-web-")));
const source = join(dir, "first storage"), target = join(dir, "second storage");
const password = randomUUID();
const repo = join(dir, "repo");
const git = (...args) => execFileSync("git", args, {cwd:dir, stdio:"pipe"});
if (process.env.TEST_GIT_REPO) {
	git("clone", "--no-local", "--", process.env.TEST_GIT_REPO, repo);
	git("-C", repo, "remote", "remove", "origin");
} else {
	git("init", "-b", "main", repo);
	git("-C", repo, "-c", "user.name=Demo", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "first");
}
const {service, base, request} = await startStandalone(dir, {password});
let browser, page;
try {
	await cp("app-client/dist", join(dir, "web"), {recursive:true});
	const api = async (path, body, code=200) => {
		const res = await request(base + path, {method:body?"POST":"GET", headers:{"content-type":"application/json"}, body:JSON.stringify(body)});
		const packet = await res.json();
		assert.equal(packet.code, code, path + " " + packet.message);
		return packet.result;
	};
	const environment = (action="list", args={}, code) => api("/projectRunner/gitEnvironment", {action, ...args}, code);
	const storage = () => api("/projectRunner/environment", {action:"storage"});
	const initial = await environment();
	assert.ok(initial.active);
	assert.ok(initial.canManage);
	const sources = initial.downloadSources;
	const common = ["github", "gh-proxy-org", "gh-proxy-com"];
	assert.deepEqual(sources.map(s => s.id), initial.os === "windows" ? ["huawei", "npmmirror", ...common] : common);
	await environment("versions", {source:"https://example.invalid"}, 400);
	if (initial.os !== "windows") {
		await environment("versions", {source:"huawei"}, 400);
		await environment("download", {source:"npmmirror", version:"2.56.1.2"}, 400);
	}
	const {id} = await api("/git/repos", {path:repo});
	browser = await chromium.launch({channel:"chrome", headless:true});
	page = await browser.newPage({viewport:{width:1330,height:840}});
	page.setDefaultTimeout(18000);
	const errors = [];
	page.on("pageerror", e => errors.push(e.message));
	const button = name => page.getByRole("button", {name: new RegExp(name + "$")}).last();
	const gitPage = () => page.locator(".app-sider-menu").getByText("Git", {exact:true}).click();
	const settings = () => button("服务端设置").click();
	const change = async (path, next) => {
		await button("设置目录").click();
		await page.getByLabel("扩展依赖下载父目录").fill(path);
		await page.getByRole("dialog").getByText(join(path, ".super-toolbox", ".gits"), {exact:true}).first().waitFor();
		await button(next).click();
	};
	await page.goto(base + "?server=" + encodeURIComponent(base));
	await page.locator("#server").fill(base);
	await page.locator("#username").fill("root");
	await page.locator("#password").fill(password);
	await page.locator("button[type=submit]").click();
	await settings();
	await change(source,"保存目录");
	await page.getByRole("dialog").waitFor({state:"hidden"});
	assert.equal((await storage()).root, join(source, ".super-toolbox"));
	await gitPage();
	await page.getByText("工作区干净", {exact:true}).first().waitFor();
	await button("Git 环境").click();
	await button("重新检测").waitFor();
	console.log("Storage set, repository loaded, Git inventory opened");
	const selected = sources.find(s => s.id === (process.env.TEST_GIT_SOURCE || "github"));
	assert.ok(selected);
	const captures = [];
	page.on("request", req => {
		if (req.url().endsWith("/projectRunner/gitEnvironment") && req.method() === "POST") {
			captures.push(req.postDataJSON());
		}
	});
	const changeSource = async s => {
		await page.getByLabel("Git 下载源", {exact:true}).click();
		await page.locator(".ant-select-item-option-content").filter({hasText:s.label}).click();
	};
	await button("在线下载").click();
	const alternate = sources.find(s => s.id !== selected.id && s.id !== sources[0].id);
	await changeSource(alternate);
	await changeSource(selected);
	await page.getByLabel("Git 发行版本", {exact:true}).waitFor({state:"attached"});
	// Simulate an expired selection. Let the real server reject the request.
	const endpoint = "**/projectRunner/gitEnvironment";
	const invalidate = route => {
		const body = route.request().postDataJSON();
		return body.action === "download"
			? route.continue({postData:JSON.stringify({...body, version:"0.0.0"})})
			: route.continue();
	};
	await page.route(endpoint, invalidate);
	await button("下载并安装").click();
	await page.locator(".ant-modal .ant-alert-error").filter({hasText:selected.label}).waitFor();
	assert.deepEqual(captures.filter(r => r.action === "versions").map(r => r.source), [sources[0].id, alternate.id, selected.id]);
	assert.equal(captures.filter(r => r.action === "download").length, 1);
	assert.equal((await environment()).tools.some(t => t.source === "download"), false);
	await page.unroute(endpoint, invalidate);
	captures.length = 0;
	const send = page.waitForRequest(req => req.url().endsWith("/projectRunner/gitEnvironment")
		&& req.method() === "POST" && req.postDataJSON().action === "download");
	await button("下载并安装").click();
	const download = (await send).postDataJSON();
	assert.equal(download.source, selected.id);
	assert.ok(download.version);
	assert.equal(captures.filter(r => r.action === "versions").length, 0);
	console.log("Git source and version submitted", download.source, download.version);
	await Promise.race([
		page.getByText("Git 安装完成，可在列表中选择使用").waitFor({timeout:180000}),
		page.locator(".ant-modal .ant-alert-error").waitFor({timeout:180000}).then(async () => {
			assert.equal(captures.filter(r => r.action === "download").length, 1);
			throw new Error(await page.locator(".ant-modal .ant-alert-error").innerText());
		})
	]);
	const installed = (await environment()).tools.find(t => t.source === "download");
	assert.ok(installed.path.startsWith(source));
	assert.equal(installed.capabilities.length, 7);
	await page.locator(".ant-flex").filter({has:page.getByText(installed.path, {exact:true})})
		.filter({has:page.getByRole("button", {name:"使用此版本"})}).last()
		.getByRole("button", {name:"使用此版本"}).click();
	await page.getByText("已指定", {exact:true}).first().waitFor();
	assert.equal((await environment()).selected, installed.id);
	await environment("delete", {id:installed.id}, 400);
	await page.keyboard.press("Escape");
	await page.getByText("Git 环境管理").waitFor({state:"hidden"});
	console.log("Downloaded Git", installed.version, "and protected the explicit selection");
	await settings();
	await change(target, "下一步");
	await page.getByText(/仅修改后续下载目录/).click();
	await button("仅修改目录").click();
	await button("迁移已有下载").waitFor();
	await access(installed.path);
	assert.equal((await storage()).items.length, 1);
	await button("迁移已有下载").click();
	await button("确认迁移").click();
	await page.getByText(/已迁移 1 项依赖/).first().waitFor({timeout:90000});
	const migrated = await environment();
	assert.equal(migrated.active, installed.id);
	const path = migrated.tools.find(t => t.id === installed.id).path;
	assert.ok(path.startsWith(target));
	await access(path);
	await assert.rejects(access(installed.path));
	await api("/git/repos/" + id + "/overview");
	console.log("Deferred migration completed, selection retained and repository still readable");
	await environment("select",{id:initial.active});
	await environment("delete",{id:installed.id});
	await assert.rejects(access(path));
	if (process.platform !== "win32") {
		// Simulate a vendor build lacking only the merge-base preview option.
		const bin = join(dir, "custom", "git");
		await mkdir(join(dir,"custom"));
		const systemGit = execFileSync("which", ["git"], {encoding:"utf8"}).trim();
		await writeFile(bin, '#!/bin/sh\ncase "$*" in *--merge-base=*) exit 129;; esac\nexec "' + systemGit + '" "$@"\n', {mode:0o755});
		await gitPage();
		await button("Git 环境").click();
		await button("手动添加").click();
		await page.getByLabel("Git 可执行文件").fill(bin);
		await button("添加并使用").click();
		await page.getByText(/不支持.*Cherry-pick/).first().waitFor();
		const partial = await environment();
		assert.equal(partial.tools.find(t => t.id === partial.active).path, bin);
		await api("/git/repos/" + id + "/overview");
		await api("/git/repos/" + id + "/cherry-pick", {}, 400);
		await rm(bin);
		await button("重新检测").click();
		await page.locator(".ant-drawer").getByText("指定的 Git 不可用",{exact:true}).first().waitFor();
		await button("恢复自动选择").click();
		await page.getByText("自动选择",{exact:true}).first().waitFor();
		assert.ok((await environment()).active);
		console.log("Partial capabilities, missing executable and recovery verified");
	}
	assert.deepEqual(errors, []);
} catch (error) {
	console.error(error.message);
	if (page) console.error((await page.locator("body").innerText()).slice(-1250).replaceAll(dir,"[temp]"));
	throw error;
} finally {
	await browser?.close();
	if (service.exitCode === null) {
		const done = once(service,"exit");
		service.kill();
		await done;
	}
	await rm(dir,{recursive:true,force:true});
}
