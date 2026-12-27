import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {existsSync, mkdtempSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, isAbsolute, join, resolve} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {closeVaultDb, getVaultDb} from "../core/utils/vaultDb.ts";
import {choice, matchAccount, originOf} from "../core/utils/git/httpsAccounts.ts";
import {registerGitRemote} from "../core/utils/git/remote.ts";
import type {Router} from "../core/router.ts";
import {httpsOrigin, matchesHttpsRepository} from "../../../shared/gitHttpsOrigin.ts";

test("HTTP service names preserve scheme, exact host and effective port", () => {
	for (const [url, canonical] of [
		["HTTP://EXAMPLE.com:80/", "http://example.com"],
		["http://example.com:443", "http://example.com:443"],
		["https://example.com:443", "https://example.com"],
		["https://example.com:80", "https://example.com:80"]
	]) assert.equal(httpsOrigin(url), canonical);
	for (const host of ["127.1", "0x7f000001", "foo:0", "foo:65536", "user@host", "host?q", "foo/dir", "001.2.3.4"])
		assert.equal(httpsOrigin("http://" + host), "");
	assert.equal(originOf("http://a:80/repo.git"), "http://a");
	for (const url of ["https://host/repo", "http://sub.host/repo", "http://host:81/repo", "http://me@host/repo"])
		assert.equal(matchesHttpsRepository(url, "http://host"), false);
	assert.equal(matchesHttpsRepository("http://HOST:80/repo", "http://host"), true);
});

// Real local Git configuration and in-memory SQLite. Network transfers and the OS keychain are simulated.
test("remote identities are scoped to a verified destination and never tried in sequence", async t => {
	const dir = mkdtempSync(join(tmpdir(), "toolbox-auth-"));
	const db = new DatabaseSync(":memory:");
	const old = Object.getOwnPropertyDescriptor(globalThis, "host");
	t.after(() => {
		if (old) Object.defineProperty(globalThis, "host", old);
		else Reflect.deleteProperty(globalThis, "host");
		closeVaultDb();
		db.close();
		rmSync(dir, {recursive:true, force:true});
	});
	const env = {...process.env, HOME:dir, USERPROFILE:dir, GIT_CONFIG_NOSYSTEM:"1",
		GIT_CONFIG_GLOBAL:join(dir, "empty"), GIT_TERMINAL_PROMPT:"0", GIT_ALLOW_PROTOCOL:"file"};
	const git = (...args: string[]) => {
		const {status, stdout, stderr} = spawnSync("git", args, {cwd:dir, env, encoding:"utf8"});
		return {code:status, stdout, stderr};
	};
	assert.equal(git("init", "-b", "main").code, 0);
	const attempts: {url:string; selection:string; auth:{key?:string}}[] = [];
	const keys = new Set<string>();
	let failure = "";
	let credentialUsed = true;
	let identityStatus: string | undefined;
	const packet = (value:unknown) => JSON.stringify({value});
	Object.assign(globalThis, {host:{
		uuid:randomUUID, absolute:isAbsolute,
		sql(op:string, sql:string, json:string) {
			if (op === "exec") return packet(db.exec(sql));
			return packet(db.prepare(sql)[op as "get" | "all" | "run"](...JSON.parse(json)));
		},
		git(op:string, json:string) {
			const [first,,,,remote] = JSON.parse(json);
			if (op === "resolve") return packet(resolve(...JSON.parse(json)));
			if (op === "parent") return packet(dirname(first));
			if (op === "base") return packet(first.split(/[\\/]/).pop());
			if (op === "stat") return packet({dir:statSync(first).isDirectory()});
			if (op === "exists") return packet(existsSync(first));
			if (op === "real") return packet(first);
			if (op === "credential") {
				if (first.action === "accountSave") keys.add(first.id);
				if (first.action === "accountDelete") keys.delete(first.id);
				return packet(first.action === "accountAvailable" && keys.has(first.id));
			}
			assert.equal(op, "git");
			if (!remote) return packet(git(...first));
			attempts.push(remote);
			if (!failure && first.includes("clone")) {
				const target = first.at(-1);
				assert.equal(git("init", "-b", "main", target).code, 0);
				assert.equal(git("-C", target, "remote", "add", "origin", remote.url).code, 0);
			}
			return packet({code:failure ? 128 : 0, stderr:failure, stdout:"", credentialUsed, identityStatus});
		}
	}});
	getVaultDb().prepare("INSERT INTO git_repo(id,name,path,update_at) VALUES(?,?,?,?)").run("repo","example",dir,1);
	const routes = new Map();
	registerGitRemote({post:(path:string, handle:unknown) => routes.set(path, handle), get:()=>{}} as Router);
	const post = async (path:string, body:object, expected = 200, gitAdmin = true) => {
		const result = await routes.get(path)({method:"POST",gitAdmin,params:path.includes(":id") ? {id:"repo"} : {},query:{},body});
		assert.equal(result.code, expected, result.message);
		assert.doesNotMatch(JSON.stringify(result), /fake-password/);
		return result.result;
	};
	const origin = "http://example.invalid";
	const url = origin + "/repo.git";
	const send = (action:string, fields:object = {}, expected = 200) =>
		post("/repos/:id/remote", {action,remote:"origin",url,insecureConfirmed:true,...fields}, expected);
	const credentials = {username:"user", password:"fake-password", remember:true};
	const rewrite = "url.https://other.invalid/.pushInsteadOf";
	assert.equal(git("config", rewrite, origin).code, 0);
	await send("add", {verify:true, credentials}, 400);
	assert.equal(git("config", "--unset", rewrite).code, 0);
	await send("add", {verify:true}, 428);
	assert.equal(git("remote").stdout, "");
	assert.equal(attempts.length, 0);
	await send("add", {verify:true, credentials});
	const bound = () => choice("repo", "origin", url);
	const work = bound();
	assert.ok(keys.has(work));
	await send("test", {insecureConfirmed:false}, 400);
	assert.throws(() => matchAccount(url, undefined), {code:428});
	const account = {action:"save",origin,username:"other",password:"fake-password",isDefault:true};
	await post("/credentials", account, 400);
	const other = await post("/credentials", {...account,insecureConfirmed:true});
	assert.equal(matchAccount(url, undefined), other.id);
	assert.equal(matchAccount(url, undefined, "repo", "origin"), work);
	for (const service of ["https://example.invalid", "http://example.invalid:8080", "http://sub.example.invalid"]) {
		assert.throws(() => matchAccount(service+"/repo", other.id), {code:400});
		assert.throws(() => matchAccount(service+"/repo", undefined), {code:428});
	}
	await send("fetch");
	assert.equal(attempts.at(-1)?.selection, work);
	failure = "fatal: Authentication failed for fake-password";
	const before = attempts.length;
	await send("test", {selection:other.id}, 422);
	assert.equal(attempts.length, before + 1);
	assert.equal(bound(), work);
	failure = "fatal: Could not resolve host: example.invalid";
	await send("test", {}, 400);
	failure = "rejected (non-fast-forward)";
	await send("test", {}, 409);
	failure = "";
	credentialUsed = false;
	const verified = () => (db.prepare("SELECT verified FROM git_https_account WHERE id=?").get(bound()) as {verified:number}).verified;
	assert.equal(verified(), 1);
	assert.equal((await send("test", {selection:other.id})).authStatus, "bound");
	assert.equal(bound(), other.id);
	const temporary = {...credentials,username:"public",remember:false};
	await send("fetch", {credentials:temporary, authStatus:"verified"});
	assert.equal(keys.size, 2);
	assert.equal(bound(), other.id);
	assert.equal((await send("fetch", {credentials:{...temporary,remember:true}})).authStatus, "unverified");
	assert.equal(keys.size, 3);
	assert.equal(verified(), 0);
	const saved = bound();
	assert.equal(matchAccount(url, undefined, "repo", "origin"), saved);
	assert.equal(matchAccount(url, undefined), other.id);
	identityStatus = "invalid";
	const denied = await send("fetch", {credentials:{...credentials, username:"denied"}});
	assert.equal(denied.authStatus, "invalid");
	assert.match(denied.authWarning, /未保存/);
	assert.equal(keys.size, 3);
	assert.equal(bound(), saved);
	identityStatus = "verified";
	assert.equal((await send("test",{credentials:{...credentials,username:"verified"}})).authStatus,"verified");
	assert.equal(verified(), 1);
	identityStatus = undefined;
	await send("test",{selection:saved});
	credentialUsed = true;
	await send("fetch");
	assert.equal(verified(), 1);
	await send("test", {selection:work});
	await send("test", {credentials:{...credentials,remember:false}});
	assert.equal(bound(), work);
	await send("test", {selection:other.id});
	assert.equal(bound(), other.id);
	const clone = await post("/clone", {url,path:join(dir,"copy"),selection:work,insecureConfirmed:true});
	assert.equal(choice(clone.id,"origin",url), work);
	const ssh = "git@example.invalid:team/repo.git";
	const auth = {ssh:"key",helper:"none",key:"demo"};
	await send("edit", {newUrl:ssh}, 428);
	failure = "Permission denied (publickey)";
	await send("edit", {newUrl:ssh,auth}, 422);
	assert.equal(git("remote","get-url","origin").stdout.trim(), url);
	assert.equal(bound(), other.id);
	failure = "";
	await send("edit", {newUrl:ssh,auth});
	assert.equal(bound(), "auto");
	await send("test", {url:ssh});
	assert.equal(attempts.at(-1)?.auth.key, "demo");
	await send("remove", {url:ssh,confirm:"origin"});
	assert.equal(git("remote").stdout, "");
	assert.equal(choice("repo","origin",ssh), "auto");
});
