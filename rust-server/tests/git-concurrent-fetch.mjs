import {test} from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {startStandalone} from "./standalone.mjs";

test("four independent fetches overlap by three and only the selected branch fast-forwards", async t => {
	const dir = await mkdtemp(join(tmpdir(), "toolbox-concurrent-fetch-"));
	const env = {...process.env, HOME:dir, USERPROFILE:dir, GIT_CONFIG_GLOBAL:join(dir, "empty.gitconfig"),
		GIT_CONFIG_NOSYSTEM:"1", GIT_TERMINAL_PROMPT:"0", NO_PROXY:"127.0.0.1", no_proxy:"127.0.0.1",
		GIT_AUTHOR_NAME:"Test", GIT_AUTHOR_EMAIL:"test@example.invalid", GIT_COMMITTER_NAME:"Test", GIT_COMMITTER_EMAIL:"test@example.invalid"};
	const git = (cwd, ...args) => execFileSync("git", args, {cwd, env, stdio:"pipe", encoding:"utf8"}).trim();
	const source = join(dir, "source"), local = join(dir, "local");
	const remotes = ["origin", "mirror", "team", "backup"];
	let active = 0, peak = 0;
	const visits = [];
	let release;
	const barrier = new Promise(resolve => {release = resolve;});
	// Hold the discovery requests until three distinct Git processes have reached the server.
	// Check actual overlaps, not the total elapsed time of a run on a possibly slow machine.
	const server = createServer(async (req, res) => {
		const {pathname, search} = new URL(req.url, "http://127.0.0.1");
		const match = /^\/(origin|mirror|team|backup)\.git\/(info\/refs|git-upload-pack)$/.exec(pathname);
		if (!match) return res.writeHead(404).end();
		try {
			if (match[2] === "info/refs") {
				visits.push(match[1]);
				peak = Math.max(peak, ++active);
				if (active >= 3) release();
				await Promise.race([barrier, delay(5000, undefined, {ref:false})]);
				await delay(700);
				active--;
			}
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const input = Buffer.concat(chunks);
			const reply = execFileSync("git", ["http-backend"], {cwd:dir, input, stdio:"pipe", env:{...env,
				GIT_PROJECT_ROOT:dir, GIT_HTTP_EXPORT_ALL:"1", PATH_INFO:pathname, QUERY_STRING:search.slice(1),
				REQUEST_METHOD:req.method, CONTENT_LENGTH:String(input.length), CONTENT_TYPE:req.headers["content-type"] || ""}});
			const split = reply.indexOf("\r\n\r\n");
			const type = reply.toString("ascii", 0, split).match(/^Content-Type: (.+)$/mi);
			res.writeHead(200, {"content-type":type[1]}).end(reply.subarray(split + 4));
		} catch {
			res.writeHead(500).end();
		}
	});
	let service;
	t.after(async () => {
		server.close();
		if (service && service.exitCode === null) {
			const done = once(service, "exit");
			service.kill();
			await done;
		}
		await rm(dir, {recursive:true, force:true});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = name => "http://127.0.0.1:" + server.address().port + "/" + name + ".git";
	git(dir, "init", "-b", "main", source);
	git(source, "commit", "--allow-empty", "-m", "base");
	git(dir, "clone", source, local);
	git(local, "branch", "other");
	const head = git(local, "rev-parse", "HEAD");
	const tips = new Map();
	for (const name of remotes) {
		await writeFile(join(source, "upstream.txt"), name);
		git(source, "add", "upstream.txt");
		git(source, "commit", "-m", name);
		tips.set(name, git(source, "rev-parse", "HEAD"));
		git(dir, "clone", "--bare", source, join(dir, name + ".git"));
		git(local, "remote", name === "origin" ? "set-url" : "add", name, url(name));
	}
	git(join(dir, "origin.git"), "branch", "other", "main");
	await writeFile(join(local, "draft.txt"), "keep this file");
	const fetchHead = join(local, ".git", "FETCH_HEAD");
	await writeFile(fetchHead, "previous fetch\n");
	const original = git(local, "status", "--porcelain");
	const standalone = await startStandalone(dir, {env});
	service = standalone.service;
	async function post(route, body, expected = 200) {
		const response = await standalone.request(standalone.base + "/git/repos" + route, {method:"POST",
			headers:{"content-type":"application/json"}, body:JSON.stringify(body)});
		const packet = await response.json();
		assert.equal(packet.code, expected, (body.action || "register") + " " + packet.message);
		return packet.result;
	}
	const {id} = await post("", {path:local});
	const endpoint = "/" + id + "/remote";
	const guard = {branch:"main", current:"main", head, confirm:"origin/main", temporary:false};
	const results = await Promise.all(remotes.map(remote => post(endpoint, {action:"fetch", remote, url:url(remote),
		selection:"anonymous", insecureConfirmed:true, ...(remote === "origin" ? {...guard, pullTarget:true} : {})})));
	assert.equal(peak, 3);
	assert.deepEqual(visits.slice().sort(), remotes.slice().sort());
	for (const name of remotes) assert.equal(git(local, "rev-parse", name + "/main"), tips.get(name));
	assert.equal(git(local, "rev-parse", "origin/other"), tips.get("origin"));
	assert.equal(git(local, "rev-parse", "HEAD"), head);
	assert.equal(git(local, "rev-parse", "other"), head);
	assert.equal(git(local, "status", "--porcelain"), original);
	assert.equal(await readFile(fetchHead, "utf8"), "previous fetch\n");

	const {fetched, url:target} = results[0];
	assert.equal(fetched, tips.get("origin"));
	assert.equal(target, url("origin"));
	const merge = {action:"mergeFetched", ...guard, remote:"origin", url:target, fetched};
	await post(endpoint, {...merge, url:url("team")}, 409);
	await post(endpoint, {...merge, head:tips.get("mirror")}, 409);
	await post(endpoint, {...merge, fetched:tips.get("team")}, 409);
	assert.equal(git(local, "rev-parse", "HEAD"), head);
	await post(endpoint, merge);
	assert.equal(git(local, "rev-parse", "HEAD"), fetched);
	assert.equal(git(local, "rev-parse", "other"), head);
	assert.equal(await readFile(join(local, "upstream.txt"), "utf8"), "origin");
	assert.equal(await readFile(join(local, "draft.txt"), "utf8"), "keep this file");
	assert.equal(visits.length, remotes.length, "merge must not fetch again");
});
