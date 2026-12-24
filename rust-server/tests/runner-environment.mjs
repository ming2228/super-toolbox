import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {access, mkdir, mkdtemp, realpath, rename, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {setTimeout as pause} from "node:timers/promises";
import {startStandalone} from "./standalone.mjs";

test("runner grants control server tools, local root controls download paths and profile choices persist separately from IDEA", async t => {
	const dir = await realpath(await mkdtemp(join(tmpdir(), "runner-tools-")));
	const root = join(dir, "demo"), tools = join(dir, "测试 tools"), jdk = join(tools, "sdk");
	const password = randomUUID();
	const env = {...process.env, SUPER_TOOLBOX_RUNNER_ROOTS: root, JAVA_HOME: undefined, MAVEN_HOME: undefined};
	let app;
	async function stop() {
		if (app && app.service.exitCode === null) {
			const closed = once(app.service, "close");
			app.service.kill();
			await closed;
		}
	}
	t.after(async () => {
		await stop();
		await rm(dir, {recursive: true, force: true});
	});
	await mkdir(join(jdk, "bin"), {recursive: true});
	const exe = name => join(jdk, "bin", process.platform === "win32" ? name + ".exe" : name);
	for (const name of ["java", "javac"]) await writeFile(exe(name), "", {mode: 0o755});
	await writeFile(join(jdk, "release"), 'JAVA_VERSION="17.0.1"\nIMPLEMENTOR="Fixture"\n');
	const maven = join(tools, "apache-maven-3.9.9"), alternate = join(dir, "apache-maven-3.8.8");
	for (const home of [maven, alternate]) {
		await mkdir(join(home, "bin"), {recursive: true});
		await writeFile(join(home, "bin", process.platform === "win32" ? "mvn.cmd" : "mvn"), "", {mode: 0o755});
	}
	await mkdir(join(root, ".idea"), {recursive: true});
	await writeFile(join(root, "pom.xml"), "<project><artifactId>demo</artifactId></project>");
	await writeFile(join(root, ".idea/misc.xml"), '<project><component name="ProjectRootManager" project-jdk-name="11"/></project>');
	await writeFile(join(root, ".idea/workspace.xml"), String.raw`<project><component name="RunManager">
		<configuration name="Main" type="Application"><module name="demo"/>
		<option name="MAIN_CLASS_NAME" value="demo.Main"/>
		<option name="ALTERNATIVE_JRE_PATH_ENABLED" value="true"/>
		<option name="ALTERNATIVE_JRE_PATH" value="C:\other\jdk-17"/>
		</configuration>
		<configuration name="Other" type="Application"><module name="demo"/>
		<option name="MAIN_CLASS_NAME" value="demo.Other"/>
		</configuration></component></project>`);
	app = await startStandalone(dir, {env, password});
	const route = "/projectRunner/environment";
	async function post(path, body, code = 200, headers = {}, request = app.request) {
		const res = await request(app.base + path, {method: "POST", headers: {"content-type": "application/json", ...headers}, body: JSON.stringify(body)});
		const packet = await res.json();
		assert.equal(packet.code, code, path + " " + body.action + " " + packet.message);
		return packet.result;
	}
	const run = (action, args, code) => post(route, {action, ...args}, code);
	await post(route, {action: "list"}, 403, {"x-forwarded-for": "192.0.2.10"});
	async function childAccount(username) {
		const child = {username, password: randomUUID()};
		const accounts = await post("/accounts/change", {action: "create", ...child});
		const target = accounts.users.find(user => user.username === username).id;
		const {token} = await post("/accounts/login", child, 200, {}, fetch);
		const headers = {"x-node-tools-account": token};
		return {
			setGrant: (previous, grant) => post("/projectRunner/savePermissions", {target, previous, grant}),
			run: (action, args, code) => post(route, {action, ...args}, code, headers, fetch),
			list: () => post("/projectRunner/list", {}, 200, headers, fetch),
		};
	}
	const reader = await childAccount("reader"), developer = await childAccount("developer");
	const query = reader.run, full = developer.run;
	async function assertDenied(request) {
		for (const action of ["list", "check", "bind", "versions", "download", "settings", "scan", "delete", "add", "remove", "alias", "default", "reveal", "cancel", "forgetRoot"]) {
			await request(action, {}, 403);
		}
		await request("versions", {kind: "maven", version: "3.9"}, 403);
		await request("download", {kind: "maven", source: "aliyun", version: "3.9.999"}, 403);
	}
	async function waitForJob(request, id, expected) {
		for (let n = 0; n < 100; n++) {
			const state = await request("list");
			assert.equal(state.job.id, id);
			if (state.job.status !== "running") {
				assert.equal(state.job.status, expected, state.job.message);
				return state;
			}
			await pause(50);
		}
		assert.fail("Environment job did not finish");
	}
	await assertDenied(query);
	await reader.setGrant(null, "query");
	await developer.setGrant(null, "full");
	await reader.list();
	const before = await run("list");
	const preview = await query("check", {version: "17"});
	const inventory = await query("list");
	for (const tool of preview.tools) {
		assert(inventory.tools.some(t => t.kind === tool.kind && t.home === tool.home));
	}
	assert.deepEqual((await run("list")).tools, before.tools);
	await developer.list();
	const defaults = await run("list");
	assert.equal(defaults.jdkDir, defaults.defaultJdkDir);
	assert.equal(defaults.mavenDir, defaults.defaultMavenDir);
	await run("settings", {jdkDir: "../invalid"}, 403);
	await run("previewStorage", {path: "../invalid"}, 400);
	const save = async path => {
		const preview = await run("previewStorage", {path});
		assert.deepEqual(preview.items, []);
		await run("saveStorage", {path, revision: "stale", migrate: false}, 400);
		return run("saveStorage", {path, revision: preview.revision, migrate: false});
	};
	const parent = join(dir, "下载 SDK");
	const storage = await save(parent);
	assert.equal(storage.root, join(parent, ".super-toolbox"));
	assert.equal((await run("previewStorage", {path: storage.root})).target, storage.root);
	const paths = {jdkDir: join(storage.root, ".jdks"), mavenDir: join(storage.root, ".mavens")};
	await access(join(storage.root, ".gits"));
	// Missing and unknown sources must never start a job on a default mirror.
	for (const args of [{kind: "jdk", version: "17.0.1+1"}, {kind: "maven", version: "3.9.999"}]) {
		await query("download", args, 400);
		await query("download", {...args, source: "unknown"}, 400);
	}
	assert.equal((await run("list")).job, null);
	for (const [request, source, label] of [[run, "apache", "Apache"], [full, "sjtu", "上海交大"], [query, "central", "Maven Central"]]) {
		await request("versions", {kind: "maven", version: "../invalid"}, 400);
		// Unsupported versions fail locally before connecting to the selected source.
		const {job} = await request("download", {kind: "maven", source, version: "3.9.999-rc-1"});
		assert.equal(job.kind, "download");
		assert.equal(job.source, label);
		assert.equal(job.canCancel, job.status === "running");
		const finished = await waitForJob(request, job.id, "error");
		assert.equal(finished.job.source, label);
		assert(finished.job.message.includes(label), finished.job.message);
		assert.match(finished.job.message, /不支持的 Maven 版本/);
		assert.equal(finished.job.canCancel, false);
		// The owner passes authorization and reaches the finished-job check.
		await request("cancel", {id: job.id}, 400);
		if (request !== query) await query("cancel", {id: job.id}, 403);
		if (request === query) await full("cancel", {id: job.id}, 400);
	}
	const scan = await full("scan", {path: tools});
	let state = await waitForJob(full, scan.job.id, "success");
	assert(state.roots.includes(tools));
	await query("cancel", {id: scan.job.id}, 403);
	const tool = state.tools.find(item => item.home === jdk);
	assert.equal(tool.major, 17);
	assert.equal(tool.managed, false);
	const id = tool.id;
	for (const request of [query, full]) {
		for (const action of ["settings", "storage", "previewStorage", "saveStorage", "cancelStorage"]) {
			await request(action, {path: tools}, 403);
		}
		await request("reveal", {id: "missing"}, 403);
	}
	await run("reveal", {id: "missing"}, 400);
	await post(route, {action: "reveal", id: "missing"}, 403, {"x-forwarded-for": "192.0.2.10"});
	await post(route, {action: "reveal", id: "missing"}, 403, {origin: "http://192.0.2.10"});
	await query("scan", {path: tools}, 403);
	await query("forgetRoot", {path: tools}, 403);
	await query("add", {kind: "maven", path: alternate}, 403);
	await query("alias", {id, alias: "internal"}, 403);
	await query("default", {id}, 403);
	await query("remove", {id}, 403);
	await query("delete", {id, directory: jdk}, 403);
	await full("forgetRoot", {path: tools});
	await full("alias", {id, alias: "internal"}, 403);
	await run("alias", {id, alias: "internal"}, 403);
	assert(!("alias" in tool) && !("aliases" in tool));
	await full("default", {id});
	const scannedMaven = state.tools.find(item => item.home === maven).id;
	const removed = await full("remove", {id: scannedMaven});
	assert(!removed.tools.some(item => item.id === scannedMaven));
	await access(join(maven, "bin"));
	const restored = await full("add", {kind: "maven", path: maven});
	const defaultMaven = restored.tools.find(item => item.home === maven).id;
	await full("default", {id: defaultMaven});
	const added = await full("add", {kind: "maven", path: alternate});
	const mavenId = added.tools.find(item => item.home === alternate).id;
	assert.equal((await query("check", {version: "sdk"})).jdk, id);
	assert.equal((await run("check", {version: "77"})).jdk, null);
	const {projects} = await post("/projectRunner/list", {});
	const profile = projects.find(p => p.name === "Main");
	const other = projects.find(p => p.name === "Other");
	assert.equal(profile.jdk, "17");
	const ref = {id: profile.id, revision: profile.revision};
	const initial = await run("check", ref);
	assert.equal(initial.profile, null);
	assert.equal(initial.jdk, id);
	assert.equal(initial.mavenProfile, null);
	assert.equal(initial.maven, defaultMaven);
	assert(!("project" in initial));
	const jdkChoice = {...ref, scope: "profile", toolId: id};
	const mavenChoice = {...ref, scope: "profile", kind: "maven", toolId: mavenId};
	const both = {...ref, scope: "profile", expected: {jdk: "", maven: ""}, bindings: {jdk: id, maven: mavenId}};
	await query("bind", both, 403);
	await full("bind", {...both, revision: "stale"}, 400);
	await full("bind", {...both, scope: "project"}, 400);
	await full("bind", {...both, bindings: {jdk: id}}, 400);
	await full("bind", {...both, bindings: {jdk: id, maven: id}}, 400);
	const unchanged = await query("check", ref);
	assert.equal(unchanged.profile, null);
	assert.equal(unchanged.mavenProfile, null);
	const confirmed = await full("bind", both);
	assert.equal(confirmed.profile, id);
	assert.equal(confirmed.mavenProfile, mavenId);
	assert.equal(confirmed.maven, mavenId);
	assert.deepEqual(confirmed.automatic, {jdk: id, maven: defaultMaven, issue: null});
	// A second tab still showing automatic selections cannot overwrite either binding.
	await full("bind", {...both, bindings: {jdk: "", maven: defaultMaven}}, 400);
	const updated = {...both, expected: both.bindings};
	await full("bind", {...updated, bindings: {jdk: "", maven: "missing"}}, 400);
	const retained = await query("check", ref);
	assert.equal(retained.profile, id);
	assert.equal(retained.mavenProfile, mavenId);
	const automatic = await full("bind", {...updated, bindings: {jdk: "", maven: ""}});
	assert.equal(automatic.profile, null);
	assert.equal(automatic.mavenProfile, null);
	assert.equal(automatic.jdk, id);
	assert.equal(automatic.maven, defaultMaven);
	await query("bind", jdkChoice, 403);
	await query("bind", mavenChoice, 403);
	await full("bind", {...jdkChoice, scope: "project"}, 400);
	await full("bind", {...mavenChoice, scope: "project"}, 400);
	await full("bind", {...jdkChoice, toolId: mavenId}, 400);
	await full("bind", {...mavenChoice, toolId: id}, 400);
	assert.equal((await full("bind", jdkChoice)).profile, id);
	const bound = await full("bind", mavenChoice);
	assert.equal(bound.profile, id);
	assert.equal(bound.mavenProfile, mavenId);
	assert.equal(bound.maven, mavenId);
	assert.equal((await query("check", ref)).mavenProfile, mavenId);
	const sibling = {id: other.id, revision: other.revision};
	await full("bind", {...both, ...sibling}, 400);
	const unaffected = await full("check", sibling);
	assert.equal(unaffected.profile, null);
	assert.equal(unaffected.mavenProfile, null);
	assert.equal(unaffected.maven, defaultMaven);
	await run("bind", {...sibling, scope: "profile", toolId: id}, 400);
	await full("delete", {id, directory: jdk}, 400);
	await reader.setGrant("query", null);
	await developer.setGrant("full", null);
	await assertDenied(query);
	await assertDenied(full);
	await stop();
	app = await startStandalone(dir, {env, password, restart: true});
	state = await run("list");
	assert.equal(state.jdkDir, paths.jdkDir);
	assert.equal(state.mavenDir, paths.mavenDir);
	assert(!state.roots.includes(tools));
	assert(state.tools.find(item => item.id === id).isDefault);
	const after = (await post("/projectRunner/list", {})).projects.find(p => p.id === profile.id);
	assert(!JSON.stringify(after).includes(id));
	assert(!JSON.stringify(after).includes(mavenId));
	const check = await run("check", {id: after.id, revision: after.revision});
	assert.equal(check.profile, id);
	assert.equal(check.jdk, id);
	assert.equal(check.mavenProfile, mavenId);
	assert.equal(check.maven, mavenId);
	const auto = await run("bind", {...mavenChoice, revision: after.revision, toolId: ""});
	assert.equal(auto.mavenProfile, null);
	assert.equal(auto.maven, defaultMaven);
	assert.equal(auto.profile, id);
	const reset = await run("bind", {id: after.id, revision: after.revision, scope: "profile", toolId: ""});
	assert.equal(reset.profile, null);
	assert.equal(reset.jdk, id);
	await rename(exe("javac"), exe("javac-missing"));
	assert.match((await run("list")).tools.find(item => item.id === id).issue, /javac/);
	await run("delete", {id, directory: jdk}, 400);
	await run("remove", {id});
	await access(exe("java"));
	await run("add", {kind: "jdk", path: jdk}, 400);
	await rename(exe("javac-missing"), exe("javac"));
	assert((await run("add", {kind: "jdk", path: jdk})).tools.some(item => item.home === jdk));
	await save(tools);
	const registered = (await run("list")).tools.find(t => t.home === jdk);
	await run("default", {id: registered.id});
	await run("bind", {...ref, revision: after.revision, scope: "profile", toolId: registered.id});
	await run("remove", {id: registered.id});
	await access(exe("javac"));
	const excluded = await run("check", {...ref, revision: after.revision});
	assert.equal(excluded.profile, null);
	assert(!excluded.tools.some(t => t.home === jdk));
	const rescan = await run("scan", {path: tools});
	const rediscovered = await waitForJob(run, rescan.job.id, "success");
	assert.equal(rediscovered.tools.find(t => t.home === jdk).isDefault, false);
	const resetPreview = await run("previewStorage", {path: ""});
	assert.equal(join(resetPreview.target, ".jdks"), defaults.defaultJdkDir);
	assert.equal(join(resetPreview.target, ".mavens"), defaults.defaultMavenDir);
});
