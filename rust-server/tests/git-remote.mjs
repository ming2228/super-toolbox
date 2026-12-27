import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {createServer as createHttpsServer} from "node:https";
import {randomUUID} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {startStandalone} from "./standalone.mjs";

async function remoteFixture(t) {
	const dir = await mkdtemp(join(tmpdir(), "toolbox-remote-"));
	const env = {...process.env, GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"), GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid"};
	const {service, base, request} = await startStandalone(dir, {env});
	t.after(async () => {
		if (service.exitCode === null) {
			const done = once(service, "exit");
			service.kill();
			await done;
		}
		await rm(dir, {recursive: true, force: true});
	});
	async function api(path, body, expected = 200, message) {
		const res = await request(base + "/git" + path, {method: body ? "POST" : "GET",
			headers: {"content-type": "application/json"}, body: JSON.stringify(body)});
		const packet = await res.json();
		assert.doesNotMatch(JSON.stringify(packet), /fixture-secret|security\/secret-scanning\/unblock-secret/);
		assert.equal(packet.code, expected, path + " " + (body?.action || "") + " " + packet.message);
		if (message) assert.match(packet.message, message);
		return packet.result;
	}
	const git = (cwd, ...args) => execFileSync("git", args, {cwd, env, stdio: "pipe", encoding: "utf8"}).trim();
	return {dir, env, base, request, api, git};
}

test("Git temporary transfers isolate remotes and preserve branch tracking", async t => {
	const {dir, api, git} = await remoteFixture(t);
	const source = join(dir, "source"), path = join(dir, "local");
	const origin = join(dir, "origin.git"), mirror = join(dir, "mirror.git");
	git(dir, "init", "-b", "main", source);
	git(source, "commit", "--allow-empty", "-m", "base");
	git(source, "branch", "obsolete");
	for (const url of [origin, mirror]) git(dir, "clone", "--bare", source, url);
	const {id} = await api("/clone", {url: origin, path});
	const endpoint = "/repos/" + id + "/remote";
	const state = () => api(endpoint);
	const send = (action, body = {}, expected, message) =>
		api(endpoint, {remote: "mirror", url: mirror, action, ...body}, expected, message);
	await send("add");
	await send("fetch");
	git(path, "branch", "--track", "other", "mirror/main");
	const initial = await state();
	const guard = {current: "main", head: initial.head};
	git(path, "config", "branch.main.pushRemote", "team/fork");
	assert.equal((await state()).pushRemote, null);
	await send("setPushRemote", {...guard, current: "other"}, 409);
	await send("setPushRemote", {...guard, url: origin}, 409);
	await send("setPushRemote", guard);
	async function assertTracking() {
		const snapshot = await state();
		assert.equal(snapshot.pushRemote, "mirror");
		assert.equal(snapshot.upstream, "origin/main");
		assert.deepEqual(snapshot.tracking.find(row => row.local === "main"), {local: "main", upstream: "origin/main"});
		assert.deepEqual(snapshot.tracking.find(row => row.local === "other"), {local: "other", upstream: "mirror/main"});
	}
	await assertTracking();

	git(source, "commit", "--allow-empty", "-m", "release");
	const release = git(source, "rev-parse", "HEAD");
	git(source, "push", mirror, "HEAD:refs/heads/release", ":refs/heads/obsolete");
	git(source, "commit", "--allow-empty", "-m", "mirror only");
	git(source, "push", mirror, "main");
	const pull = {...guard, branch: "release", temporary: true, confirm: "mirror/release"};
	await send("pull", {...pull, temporary: false}, 400);
	await send("pull", {...pull, confirm: "mirror/main"}, 400);
	assert.equal(git(path, "rev-parse", "HEAD"), initial.head);
	await send("pull", pull);
	assert.equal(git(path, "rev-parse", "HEAD"), release);
	assert.equal(git(path, "rev-parse", "mirror/main"), git(source, "rev-parse", "HEAD"));
	assert.equal(git(path, "branch", "-r", "--list", "mirror/obsolete"), "");
	assert.equal(git(path, "rev-parse", "origin/obsolete"), initial.head);
	await assertTracking();

	git(path, "commit", "--allow-empty", "-m", "local only");
	const head = git(path, "rev-parse", "HEAD");
	await send("setPushRemote", guard, 409);
	const push = {...pull, head};
	for (const action of ["checkPush", "push"]) {
		await send(action, {...push, confirm: undefined}, 400);
		await send(action, {...push, temporary: false}, 400);
	}
	await send("checkPush", push);
	assert.equal(git(mirror, "rev-parse", "release"), release);
	await send("push", push);
	assert.equal(git(mirror, "rev-parse", "release"), head);
	assert.equal(git(origin, "rev-parse", "main"), initial.head);
	await assertTracking();

	await send("pull", {...push, branch: "main", confirm: "mirror/main"}, 409, /^分支已分叉/);
	git(source, "switch", "--orphan", "unrelated");
	git(source, "commit", "--allow-empty", "-m", "new root");
	git(source, "push", mirror, "unrelated");
	await send("pull", {...push, branch: "unrelated", confirm: "mirror/unrelated"}, 409, /^没有共同历史/);
	assert.equal(git(path, "rev-parse", "HEAD"), head);
	await assertTracking();
});

test("Git remote operations use a temporary bare repository and reject stale or unsafe requests", async t => {
	const {dir, env, base, request, api, git} = await remoteFixture(t);
	const source = join(dir, "source"), url = join(dir, "bare.git"), path = join(dir, "本地 repo");
	git(dir, "init", "-b", "main", source);
	await writeFile(join(source, "本地修改.txt"), "base");
	await writeFile(join(source, "staged"), "base");
	git(source, "add", ".");
	git(source, "commit", "-m", "first");
	git(source, "branch", "topic/test");
	git(dir, "clone", "--bare", source, url);
	git(source, "remote", "add", "origin", url);
	// Simulate a remote browser. The authenticated account determines Git access,
	// while only a direct local request may open the host's file manager.
	async function remote(route, body, token, expected = 200) {
		const sendRequest = token || route === "/accounts/login" ? fetch : request;
		const response = await sendRequest(base + route, {
			method: body ? "POST" : "GET", body: JSON.stringify(body),
			headers: {"content-type":"application/json", "x-forwarded-for":"192.0.2.1",
				...(token ? {"x-node-tools-account":token} : {})}
		});
		const packet = await response.json();
		assert.equal(packet.code, expected, route + " " + packet.message);
		return packet.result;
	}
	assert.deepEqual(await remote("/git/access"), {local:false, credentials:true, system:true});
	assert.equal((await api("/access")).local, true);
	const password = randomUUID();
	const created = await remote("/accounts/change", {action:"create",username:"member",password});
	const to = created.users.find(u => u.username === "member").id;
	const login = async () => (await remote("/accounts/login",{username:"member",password})).token;
	const root = created.users.find(u => u.id === "root");
	assert.ok(root.features.includes("git"));
	assert.ok(!root.delegable.includes("git"));
	for (const body of [
		{action:"grant",feature:"git",to,delegate:false},
		{action:"assign",targets:null,items:[{feature:"git",delegate:true}]},
		{action:"saveRole",name:"git-role",items:[{feature:"mcp-settings"},{feature:"git"}]}
	]) await remote("/accounts/change",body,undefined,400);
	const user = await login();
	await remote("/git/access",undefined,user,403);
	await remote("/localFiles/fs/browse",{},user,403);
	const gitEnvironment = "/projectRunner/gitEnvironment";
	await remote(gitEnvironment, {action:"list"}, user, 403);
	const environment = await remote(gitEnvironment, {action:"list"});
	assert.equal(environment.canManage, false);
	assert.ok(environment.active);
	for (const action of ["select", "add", "download", "remove", "delete", "versions"]) {
		await remote(gitEnvironment, {action}, user, 403);
		await remote(gitEnvironment, {action}, undefined, 403);
	}
	const attempt = {gitAdmin:true,localRoot:true,admin:true};
	await remote("/git/credentials",undefined,user,403);
	await remote("/git/credentials",{...attempt,action:"save"},user,403);
	await remote("/git/credential-targets",undefined,user,403);
	await remote("/git/credential-test",{...attempt,id:randomUUID(),url:"https://127.0.0.1:1/private.git"},user,403);
	await remote("/git/ssh",{...attempt,action:"sshList"},user,403);
	await remote("/git/repos",{path:"relative"},undefined,400);
	await remote("/git/repos",{path:"//example.invalid/share"},undefined,400);
	await remote("/git/repos",undefined,user,403);
	await remote("/git/repos",{path:source},user,403);
	await remote("/git/clone",{url,path:join(dir,"user-clone"),...attempt},user,403);
	for (const unsafe of ["https://fixture-secret@example.invalid/repo", "https://example.invalid/repo?token=fixture-secret",
		"ext::x", "--upload-pack=bad", "file:///some/path", "http://example.invalid/repo"]) {
		await api("/clone", {url: unsafe, path}, 400);
	}
	const repo = await remote("/git/clone", {url, path});
	const route = "/git/repos/"+repo.id;
	const target = {...attempt,remote:"origin",url};
	await remote(route+"/log", undefined, user,403);
	await remote(route+"/reveal", attempt, user,403);
	await remote(route+"/remote",{...target,action:"fetch"},user,403);
	for (const action of ["credentialSave","credentialClear","sshList","auth","selectAccount","promote"]) {
		await remote(route+"/remote",{...target,action},user,403);
	}
	await remote(route+"/remote",{...target,action:"test",credentials:{remember:true}},user,403);
	await remote(route+"/remote",{action:"add",remote:"newssh",url:"git@example.invalid:team/project.git"},user,403);
	await remote(route+"/remote",{action:"test",remote:"newssh",url:"git@example.invalid:team/project.git"},user,403);
	await remote("/git/repos/"+repo.id+"/reveal", attempt, undefined, 403);
	await api("/clone", {url, path}, 400);
	const endpoint = "/repos/" + repo.id + "/remote";
	const send = (action, body = {}, expected, message) => api(endpoint, {remote: "origin", url, action, ...body}, expected, message);
	const initial = await api(endpoint);
	assert.equal(initial.upstream, "origin/main");
	assert.deepEqual(initial.counts, {ahead: 0, behind: 0});
	assert.deepEqual(initial.remotes, [{name: "origin", url}]);
	const vaultUrl = "https://example.invalid/" + randomUUID() + ".git";
	const https = {url: vaultUrl, remote: "secure"};
	await send("add", https);
	await send("credentialSave", {...https, url:vaultUrl+"x", username:"demo", password:"fixture-secret"},409);
	if (process.platform === "win32") {
		try {
			await send("credentialSave", {...https, username:"demo", password:"fixture-secret"});
			assert.equal((await api(endpoint)).remotes.find(item=>item.name==="secure").saved,true);
		} finally {
			await send("credentialClear", https);
		}
		assert.equal((await api(endpoint)).remotes.find(item=>item.name==="secure").saved,false);
	}
	git(path,"remote","remove","secure");
	await api("/ssh", {action:"sshScan",url:"-oProxyCommand=x"},400);
	await api("/ssh", {action:"sshGenerate",key:"../invalid"},400);
	const creds={username:"local",password:"fixture-secret $ ' &",remember:false};
	let authenticated=0;
	let deniedPush=false;
	const server=createServer((req,res)=>{
		if(req.url.startsWith("/public.git/")){
			if(req.url.includes("service=git-receive-pack")){
				deniedPush=true;
				return res.writeHead(403).end();
			}
			return res.writeHead(200,{"content-type":"text/plain"}).end("");
		}
		if(req.headers.authorization !== "Basic "+Buffer.from(creds.username+":"+creds.password).toString("base64")){
			res.writeHead(401,{"WWW-Authenticate":'Basic realm="test"'}).end();
			return;
		}
		authenticated++;
		if (req.url.startsWith("/bare.git/")) {
			const address = new URL(req.url, "http://localhost");
			const chunks = [];
			req.on("data", chunk => chunks.push(chunk));
			req.on("end", () => {
				const input = Buffer.concat(chunks);
				const reply = execFileSync("git", ["http-backend"], {
					cwd: dir, input, stdio: "pipe",
					env: {...env, GIT_PROJECT_ROOT: dir, GIT_HTTP_EXPORT_ALL: "1", REMOTE_USER: "local",
						PATH_INFO: address.pathname, QUERY_STRING: address.search.slice(1), REQUEST_METHOD: req.method,
						CONTENT_LENGTH: String(input.length), CONTENT_TYPE: req.headers["content-type"] || ""}
				});
				const split = reply.indexOf("\r\n\r\n");
				const type = reply.toString("ascii", 0, split).match(/^Content-Type: (.+)$/mi);
				res.writeHead(200, {"content-type": type[1]}).end(reply.subarray(split + 4));
			});
			return;
		}
		res.writeHead(200,{"content-type":"text/plain"}).end("");
	}).listen(0,"127.0.0.1");
	await once(server,"listening");
	try {
		const http={remote:"local-http",url:"http://127.0.0.1:"+server.address().port+"/repo.git"};
		await send("add",http);
		const userRemote = route + "/remote";
		await remote(userRemote,{...http,action:"add"},user,403);
		await remote(userRemote,{...http,action:"test",credentials:{...creds,insecureConfirmed:true}},user,403);
		await remote(userRemote,{...http,action:"test"},user,403);
		await send("credentialSave",{...http,...creds},400);
		await send("test",{...http,credentials:creds},400);
		await send("test",http,428);
		assert.equal(authenticated,0);
		const credentials={...creds,insecureConfirmed:true};
		assert.equal((await send("test",{...http,credentials})).authenticated,true);
		assert.ok(authenticated>0);
		await send("test",http,428);
		const readOnly={remote:"public",url:http.url.replace("/repo.git","/public.git")};
		await send("add",readOnly);
		assert.equal((await send("test",{...readOnly,credentials})).authenticated,false);
		assert.equal((await send("test",{...readOnly,selection:"anonymous"})).authenticated,false);
		git(path,"switch","-c","preview");
		const preview = {credentials, current:"preview", branch:"preview", head:initial.head};
		await send("checkPush",{...readOnly,...preview},422,/认证失败/);
		assert.ok(deniedPush,"push check must contact git-receive-pack even when reads succeed");
		const writable = {remote:"writable",url:http.url.replace("/repo.git","/bare.git")};
		await send("add", writable);
		assert.equal((await send("checkPush", {...writable, ...preview})).authenticated, true);
		assert.equal(git(url, "branch", "--list", "preview"), "");
		await send("push", {...writable, ...preview, confirm:"writable/preview"});
		assert.equal(git(url, "rev-parse", "preview"), initial.head);
		await send("pull", {...writable, ...preview});
		git(path,"switch","main");
		git(path,"remote","remove","writable");
		assert.doesNotMatch(git(path,"config","--local","--list"),/fixture-secret/);
		if (process.platform === "win32") {
			const confirmed = {...http, insecureConfirmed:true};
			try {
				assert.equal((await send("test",{...confirmed, credentials:{...creds, remember:true}})).authenticated,true);
				const saved = await api("/credentials");
				assert.equal(saved.length,1);
				assert.equal(saved[0].origin,new URL(http.url).origin);
				assert.equal(saved[0].isDefault,false);
				assert.equal((await send("test",confirmed)).authenticated,true);
				// A different remote without an explicit binding still needs a choice.
				await send("test",{...readOnly, insecureConfirmed:true},428);
				assert.equal(saved[0].verified,true);
				const publicResult = await send("test",{...readOnly, insecureConfirmed:true,
					credentials:{...creds,username:"anonymous-read",remember:true}});
				assert.equal(publicResult.authenticated,false);
				assert.equal(publicResult.authStatus,"unverified");
				const pending = (await api("/credentials")).find(a => a.username==="anonymous-read");
				assert.equal(pending.verified,false);
				assert.equal(pending.uses,1);
				assert.equal((await api(endpoint)).remotes.find(r=>r.name===readOnly.remote).https.selection,pending.id);
				assert.equal((await send("test",{...readOnly,insecureConfirmed:true})).authenticated,false);
			} finally {
				for (const account of await api("/credentials")) {
					if (account.origin === new URL(http.url).origin) await api("/credentials",{action:"delete",id:account.id});
				}
			}
		}
		git(path,"remote","remove","public");
		git(path,"remote","remove","local-http");
	} finally {server.close();}
	const topic = initial.branches.find(b => b.branch === "topic/test");
	assert.ok(topic);
	await send("track", {...topic, create: true, local: "feature"});
	assert.equal(git(path, "rev-parse", "--abbrev-ref", "feature@{u}"), "origin/topic/test");
	await send("track", {...topic, local: "main"});
	assert.equal((await api(endpoint)).upstream, "origin/topic/test");
	await send("track", {...initial.branches.find(b => b.branch === "main"), local: "main"});
	const auth = {helper: "none", ssh: "system"};
	await send("auth", {auth});
	assert.deepEqual((await api(endpoint)).auth, auth);
	await send("auth", {auth: {...auth, helper: "store"}}, 400);
	assert.equal((await send("test")).authenticated,null);
	await send("add", {remote: "--invalid"}, 400);
	await send("add", {remote: "second"});
	assert.equal((await api(endpoint)).remotes.length, 2);
	git(path, "remote", "add", "unsafe", "https://fixture-secret@example.invalid/repo");
	assert.equal((await api(endpoint)).remotes.find(r => r.name === "unsafe").url, null);
	await send("fetch", {remote: "unsafe"}, 409);
	const guard = {current: "main", branch: "main", head: initial.head};
	await send("checkPush", {...guard, current: "feature"}, 409);
	await send("checkPush", {...guard, branch: "topic/test"}, 400);
	await send("push", guard, 400);
	await send("delete", topic, 400);
	const deleteTopic = {...topic, confirm: "origin/topic/test"};
	git(url, "symbolic-ref", "HEAD", "refs/heads/topic/test");
	await send("delete", deleteTopic, 409, /不能删除远端默认分支/);
	git(url, "symbolic-ref", "HEAD", "refs/heads/missing");
	await send("delete", deleteTopic, 409, /无法确认远端默认分支/);
	git(url, "symbolic-ref", "HEAD", "refs/heads/main");
	git(path, "config", "--add", "remote.origin.pushurl", url);
	git(path, "config", "--add", "remote.origin.pushurl", join(dir, "other.git"));
	await send("delete", deleteTopic, 409, /地址不受支持或已变化/);
	git(path, "config", "--unset-all", "remote.origin.pushurl");
	assert.equal(git(url, "rev-parse", "refs/heads/topic/test"), topic.hash);
	await writeFile(join(source, "incoming"), "remote");
	git(source, "add", "incoming");
	git(source, "commit", "-m", "second");
	git(source, "push", "origin", "main", "main:topic/test");
	await send("delete", deleteTopic, 409, /远端分支已变化或不存在/);
	await send("fetch");
	assert.deepEqual((await api(endpoint)).counts, {ahead: 0, behind: 1});
	await send("delete", deleteTopic, 409, /远程分支已变化/);
	const updated = (await api(endpoint)).branches.find(b => b.branch === "topic/test");
	await send("delete", {...updated, confirm: "origin/topic/test"});
	assert.equal(git(url, "branch", "--list", "topic/test"), "");
	git(path, "switch", "feature");
	await send("pull", {...guard, current: "feature", branch: "topic/test"}, 409, /远端分支不存在/);
	assert.equal(git(path, "rev-parse", "HEAD"), initial.head);
	git(path, "switch", "main");
	await writeFile(join(path, "local"), "unsaved");
	await writeFile(join(path, "本地修改.txt"), "worktree");
	await writeFile(join(path, "staged"), "index");
	git(path, "add", "staged");
	await writeFile(join(path, "staged"), "later edit");
	const dirty = git(path, "status", "--porcelain");
	await send("pull", guard);
	assert.equal(git(path, "rev-parse", "HEAD"), git(source, "rev-parse", "HEAD"));
	assert.equal(await readFile(join(path, "incoming"), "utf8"), "remote");
	assert.equal(git(path, "status", "--porcelain"), dirty);
	assert.equal(git(path, "show", ":staged"), "index");
	assert.equal(await readFile(join(path, "staged"), "utf8"), "later edit");
	assert.equal(await readFile(join(path, "local"), "utf8"), "unsaved");
	const second = git(path, "rev-parse", "HEAD");
	await send("pull", {...guard, head: second});
	for (const file of ["本地修改.txt", "staged", "local"]) await writeFile(join(source, file), "incoming update");
	git(source, "add", ".");
	git(source, "commit", "-m", "overlap");
	git(source, "push", "origin", "main");
	await send("pull", {...guard, head: second}, 409, /工作区.*冲突[\s\S]*本地修改\.txt/);
	assert.equal(git(path, "rev-parse", "HEAD"), second);
	assert.equal(git(path, "status", "--porcelain"), dirty);
	assert.equal(await readFile(join(path, "本地修改.txt"), "utf8"), "worktree");
	assert.equal(git(path, "show", ":staged"), "index");
	git(path, "restore", "--staged", "--worktree", "--", "本地修改.txt", "staged");
	await send("pull", {...guard, head: second}, 409, /工作区.*冲突[\s\S]*local/);
	assert.equal(await readFile(join(path, "local"), "utf8"), "unsaved");
	await rm(join(path, "local"));
	await send("pull", {...guard, head: second});
	assert.equal(git(path, "rev-parse", "HEAD"), git(source, "rev-parse", "HEAD"));
	git(path, "commit", "--allow-empty", "-m", "third");
	const ahead = await api(endpoint);
	assert.deepEqual(ahead.counts, {ahead: 1, behind: 0});
	assert.deepEqual(ahead.unpushedHashes, [git(path, "rev-parse", "HEAD")]);
	const unmarked = await api(endpoint.replace(/remote$/, "log?skipPushState=1&search=third"));
	assert.equal(unmarked.commits[0].hash, ahead.unpushedHashes[0]);
	assert.equal(unmarked.commits[0].unpushedTo, undefined);
	await send("push", {...guard, confirm: "origin/main"}, 409);
	await send("checkPush", guard, 409);
	const head = git(path, "rev-parse", "HEAD");
	const push = {...guard, head, confirm: "origin/main"};
	const hook = join(url, "hooks", "pre-receive");
	await writeFile(hook, `#!/bin/sh
cat >&2 <<'EOF'
error: GH013: Repository rule violations found for refs/heads/main.
—— GITHUB PUSH PROTECTION ——————————————————————
  Push cannot contain secrets
  —— GitHub Personal Access Token ——————————————
    locations:
      - commit: ${head}
        path: config/.env:7
    TOKEN=fixture-secret
    https://github.com/example/repo/security/secret-scanning/unblock-secret/fixture-id
EOF
exit 1
`, {mode: 0o755});
	try {
		await send("push", push, 409, new RegExp(`(?=.*GH013)(?=.*${head.slice(0, 12)})(?=.*config/\\.env:7)`, "s"));
		assert.equal(git(url, "rev-parse", "main"), git(source, "rev-parse", "HEAD"));
	} finally {
		await rm(hook);
	}
	await send("push", push);
	assert.equal(git(url, "rev-parse", "main"), head);
	git(path, "switch", "-c", "publish");
	const publish = {current: "publish", branch: "publish", head};
	assert.equal((await send("checkPush", publish)).authenticated, null);
	assert.equal(git(url, "branch", "--list", "publish"), "");
	assert.equal(git(path, "for-each-ref", "--format=%(upstream)", "refs/heads/publish"), "");
	await send("push", {...publish, confirm: "origin/publish"});
	assert.equal((await api(endpoint)).upstream, "origin/publish");
	git(path, "switch", "main");
	git(path, "commit", "--allow-empty", "-m", "local");
	git(source, "pull", "--ff-only", "origin", "main");
	git(source, "commit", "--allow-empty", "-m", "independent");
	git(source, "push", "origin", "main");
	const local = git(path, "rev-parse", "HEAD");
	await send("pull", {...guard, head: local}, 409);
	assert.equal(git(path, "rev-parse", "HEAD"), local);
	const divergent = await api(endpoint);
	assert.deepEqual(divergent.counts, {ahead: 1, behind: 1});
	assert.deepEqual(divergent.unpushedHashes, [local]);
});

test("HTTPS accounts are scoped to one origin and a repository can override the default", {
	skip: process.platform !== "win32" && "Requires an interactive OS keychain outside Windows"
}, async t => {
	const dir = await mkdtemp(join(tmpdir(), "toolbox-https-"));
	const env = {...process.env, HOME: dir, USERPROFILE: dir, GIT_CONFIG_GLOBAL: join(dir, "empty.gitconfig"),
		GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1"};
	const git = (...args) => execFileSync("git", args, {cwd:dir, env, stdio:"pipe", encoding:"utf8"}).trim();
	const cert = join(dir, "cert.pem"), key = join(dir, "key.pem");
	// A standalone credential test has no repository-level CA or SSL configuration.
	env.GIT_SSL_CAINFO = cert;
	env.GIT_SSL_BACKEND = "openssl";
	const openssl = join(git("--exec-path"), "../../bin/openssl.exe");
	execFileSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
		"-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", cert], {cwd:dir, env, stdio:"pipe"});
	const tls = {cert: await readFile(cert), key: await readFile(key)};
	// Challenge Git before accepting its Basic header. Never record or print the header.
	const seen = [];
	const password = "fixture-secret-" + randomUUID();
	const names = ["personal","work","once","legacy","renamed"];
	const identities = new Map(names.map(name => ["Basic " + Buffer.from(name + ":" + password).toString("base64"), name]));
	let requests = 0;
	let publicAuthorization = false;
	const listen = async () => {
		const server = createHttpsServer(tls, (req,res) => {
			requests++;
			if (req.url.startsWith("/public.git/")) {
				if (req.headers.authorization) publicAuthorization = true;
				return res.writeHead(200,{"content-type":"text/plain"}).end("");
			}
			const user = identities.get(req.headers.authorization);
			if (!user) return res.writeHead(401,{"WWW-Authenticate":'Basic realm="test"'}).end();
			seen.push(user);
			if (req.url.startsWith("/restricted.git/") && user !== "personal") return res.writeHead(403).end();
			res.writeHead(200,{"content-type":"text/plain"}).end("");
		}).listen(0,"127.0.0.1");
		await once(server,"listening");
		t.after(() => server.close());
		return "https://127.0.0.1:" + server.address().port;
	};
	const origin = await listen(), other = await listen();
	const {service, base, request} = await startStandalone(dir,{env});
	async function api(path, body, expected = [200]) {
		const res = await request(base + "/git" + path,{method:body ? "POST" : "GET",
			headers:{"content-type":"application/json"},body:JSON.stringify(body)});
		const packet = await res.json();
		assert.ok(!JSON.stringify(packet).includes(password), "response exposed the test password");
		assert.ok(expected.includes(packet.code), [path,body?.action,packet.code,packet.message].join(" "));
		return packet.result;
	}
	const accounts = () => api("/credentials");
	const update = (action,params,expected) => api("/credentials",{action,...params},expected);
	const repo = async (name,host) => {
		const path = join(dir,name);
		git("init","-b","main",path);
		git("-C",path,"config","http.sslBackend","openssl");
		git("-C",path,"config","http.sslCAInfo",cert);
		const url = host + "/" + randomUUID() + ".git";
		git("-C",path,"remote","add","origin",url);
		const {id} = await api("/repos",{path});
		const endpoint = "/repos/" + id + "/remote";
		const send = (action,fields,expected) => api(endpoint,{remote:"origin",url,action,...fields},expected);
		return {
			target: {repoId:id,remote:"origin",url},
			send, state: async () => (await api(endpoint)).remotes[0].https,
			async check(user, credentials, expected = user ? 200 : 428) {
				seen.length = 0;
				await send("test",{credentials},[expected]);
				assert.deepEqual([...new Set(seen)],user ? [user] : []);
			}
		};
	};
	let legacy;
	t.after(async () => {
		try {
			if (legacy) await legacy.send("credentialClear");
			for (const account of await accounts()) {
				if (account.origin === origin) await update("delete",{id:account.id});
			}
		} finally {
			if (service.exitCode === null) {
				const done = once(service,"exit");
				service.kill();
				await done;
			}
			await rm(dir,{recursive:true,force:true});
		}
	});
	await update("save",{origin:origin+"/repo.git",username:"invalid",password,isDefault:true},[400]);
	await update("save",{origin:"http://example.invalid",username:"invalid",password,isDefault:true},[400]);
	const personal = await update("save",{origin,username:"personal",password,isDefault:true});
	const work = await update("save",{origin,username:"work",password,isDefault:false,testUrl:origin+"/initial.git"});
	const probe = (payload, expected) => api("/credential-test",payload,expected);
	const manual = {id:work.id,url:origin+"/unregistered.git"};
	const draft = {origin,username:"once",password};
	const savedUrl = async id => (await accounts()).find(row => row.id === id).testUrl;
	const edit = {id:work.id,origin,username:"work"};
	assert.equal(await savedUrl(work.id),origin+"/initial.git");
	assert.equal(await savedUrl(personal.id),undefined);
	await update("save",{...edit,testUrl:" "+manual.url+" "});
	await update("save",edit); // Older clients omit the field.
	for (const testUrl of [other+"/private.git", origin+"/repo.git?token=hidden",origin.replace("//","//user@")+"/repo.git"]) {
		await update("save",{...edit,testUrl},[400]);
	}
	assert.equal(await savedUrl(work.id),manual.url);
	await update("save",{...edit,testUrl:""});
	assert.equal(await savedUrl(work.id),undefined);
	await update("save",{...edit,testUrl:origin+"/initial.git"});
	const original = await accounts();
	const firstRequest = requests;
	await probe({url:manual.url,draft:{...draft,password:""}},[400]);
	await probe({url:other+"/repo.git",draft},[400]);
	await probe({id:work.id,url:other+"/repo.git",draft:{...draft,origin:other,password:""}},[400]);
	await probe({...manual,draft:{...draft,origin:other}},[400]);
	assert.equal(requests,firstRequest);
	assert.equal((await probe({url:manual.url,draft})).authenticated,true);
	assert.deepEqual([...new Set(seen)],["once"]);
	seen.length = 0;
	assert.equal((await probe({...manual,draft:{...draft,username:"renamed",password:""}})).authenticated,true);
	assert.deepEqual([...new Set(seen)],["renamed"]);
	seen.length = 0;
	await probe({...manual,draft:{...draft,password:"wrong"}},[422]);
	assert.deepEqual(seen,[],"an invalid draft must not use saved credentials");
	assert.equal((await probe({url:origin+"/public.git",draft})).authenticated,false);
	assert.deepEqual(await accounts(),original);
	assert.equal((await probe(manual)).authenticated,true);
	assert.deepEqual([...new Set(seen)],["work"]);
	seen.length = 0;
	await probe({id:work.id,url:origin+"/restricted.git"},[422]);
	assert.deepEqual([...new Set(seen)],["work"],"a rejected test must not fall back to the service default");
	assert.equal((await probe({id:work.id,url:origin+"/public.git"})).authenticated,false);
	assert.equal(publicAuthorization,false);
	const before = requests;
	await probe({id:work.id,url:other+"/private.git"},[400]);
	await probe({id:work.id,url:origin+"/private.git?token=hidden"},[400]);
	await probe({id:work.id,url:origin.replace("https:", "http:")+"/private.git"},[400]);
	assert.equal(requests,before);
	const a = await repo("alpha",origin), b = await repo("beta",origin), c = await repo("another-port",other);
	await a.send("add",{remote:"invalid",url:"https://example.invalid:65536/test.git"},[400]);
	git("-C",join(dir,"alpha"),"remote","add","z-invalid","https://example.invalid:65536/test.git");
	assert.equal((await a.state()).origin,origin);
	await a.check("personal");
	await b.check("personal");
	await c.check(null);
	await c.send("selectAccount",{selection:work.id},[400,409]);
	await b.send("selectAccount",{selection:work.id});
	assert.equal((await b.state()).selection,work.id);
	seen.length = 0;
	git("-C",join(dir,"beta"),"config","remote.origin.pushurl",other+"/push-only.git");
	assert.ok((await api("/credential-targets")).some(item=>item.repoId===b.target.repoId && item.url===b.target.url));
	assert.equal((await probe({...b.target,id:personal.id})).authenticated,true);
	git("-C",join(dir,"beta"),"config","--unset","remote.origin.pushurl");
	assert.deepEqual([...new Set(seen)],["personal"]);
	assert.equal((await b.state()).selection,work.id);
	const afterProbe = requests;
	await probe({...b.target,id:personal.id,url:origin+"/moved.git"},[409]);
	assert.equal(requests,afterProbe);
	assert.equal((await accounts()).find(item=>item.id===work.id).uses,1);
	await b.check("work");
	await b.check("once",{username:"once",password,remember:false});
	await b.check("work");
	await a.check("personal");
	await b.send("selectAccount",{selection:"system"});
	await b.check(null,undefined,422);
	await b.send("selectAccount",{selection:"auto"});
	await update("default",{id:work.id});
	await b.check("work");
	await update("save",{id:work.id,origin,username:"renamed",password:"",isDefault:true});
	await a.check("renamed");
	await update("save",{id:work.id,origin:other,username:"renamed",password:"",isDefault:true},[400,409]);
	await a.send("credentialSave",{username:"legacy",password});
	legacy = a;
	assert.equal((await a.state()).legacyUser,"legacy");
	const sshUrl = "git@127.0.0.1:example/repo.git";
	await a.send("add",{remote:"ssh",url:sshUrl});
	const targets = await api("/credential-targets");
	assert.equal(targets.length,4);
	assert.ok(targets.some(item => item.repoId===a.target.repoId && item.repoName==="alpha" &&
		item.remote==="origin" && item.url===a.target.url && item.legacyUser==="legacy"));
	assert.ok(targets.some(item => item.repoId===a.target.repoId && item.remote==="ssh" && item.url===sshUrl));
	seen.length = 0;
	assert.equal((await probe({...a.target,id:work.id})).authenticated,true);
	assert.deepEqual([...new Set(seen)],["renamed"]);
	await a.check("legacy");
	await b.check("renamed");
	await a.send("promote");
	await b.check("legacy");
	await a.send("promote",{},[400,409]);
	await a.send("selectAccount",{selection:personal.id});
	await a.check("personal");
	await update("delete",{id:personal.id});
	assert.equal((await a.state()).selection,"auto");
	await a.check("legacy");
	const promoted = (await accounts()).find(item=>item.username==="legacy");
	assert.equal(promoted.isDefault,true);
	await update("delete",{id:promoted.id});
	await b.check(null);
	await a.check("legacy");
});
