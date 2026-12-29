import {accountForTest, accountDetails, choice, chooseAccount, credentials, forgetLegacyChoice, matchAccount, markVerified, originOf, rememberAccount, saveChoice, RemoteError} from "./httpsAccounts.js";
import files, {execFile, gitAuth} from "../../../storage/git.js";
import type {Router, RouteRequest} from "../../router.js";
import {Result} from "../../entity/Result.js";
import {assertNoOperation, readPushRefs, readPushState, resolveWorktree} from "./read.js";
import {createGitRepo, getGitRepo, listGitRepos, rememberRemotes} from "./repoStore.js";
import {githubRejection} from "./githubRejection.js";

type Body = Record<string, unknown>;
type Auth = {ssh: string; helper: string; key?: string};
const helpers = ["osxkeychain", "manager", "manager-core", "libsecret", "cache"];
const temporary: Auth = {ssh: "agent", helper: "none"};
const defaults: Auth = {ssh: "agent", helper: "system"};
export const remoteName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,126}$/;

function field(value: unknown): string {
	if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
		throw new RemoteError("参数缺失或格式不合法");
	}
	return value.trim();
}

function authOptions(value: unknown): Auth {
	const auth = value as Auth;
	if (!["agent", "system", "key"].includes(auth?.ssh) || !["system", "none", ...helpers].includes(auth?.helper)) {
		throw new RemoteError("不支持此认证方式");
	}
	if (auth.ssh === "key") {
		if (typeof auth.key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(auth.key)) throw new RemoteError("请选择 SSH 密钥");
		return {ssh: auth.ssh, helper: auth.helper, key: auth.key};
	}
	return {ssh: auth.ssh, helper: auth.helper};
}

function protocol(url: string) {
	// No URL userinfo on HTTP(S), no query strings, helper schemes or network shares.
	if (/[\x00-\x1f\x7f?#]/.test(url)) return;
	if (/^https?:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?\/[\w./~+-]+$/.test(url)) {
		if (originOf(url)) return url.startsWith("http:") ? "http" : "https";
		return;
	}
	if (/^ssh:\/\/(?:[\w.][\w.-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?\/[\w./~+-]+$/.test(url)
		|| /^[\w.][\w.-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[\w./~+-]+$/.test(url)) return "ssh";
	if (files.isAbsolute(url) && !/^[/\\]{2}/.test(url)
		&& files.existsSync(files.join(url, "HEAD")) && files.existsSync(files.join(url, "objects"))) return "file";
}

function checkedUrl(value: unknown) {
	const url = field(value);
	if (!protocol(url)) throw new RemoteError("请使用不含密码或令牌的 HTTP、HTTPS、SSH 地址，或本机裸仓库绝对路径");
	return url;
}

// Never forward raw Git diagnostics. They may contain a configured URL, tokens or server output.
async function run(args: string[], optional = false, remote?: {url: string; auth: Auth; credentials?: unknown; credentialUsed?: boolean; identityStatus?: string}) {
	try {
		const result = await execFile("git", args, {remote});
		if (remote) {
			remote.credentialUsed = result.credentialUsed === true;
			remote.identityStatus = result.identityStatus;
		}
		return result.stdout.replace(/\r?\n$/, "");
	} catch (error) {
		const e = error as {code?: number; stderr?: string; message?: string};
		if (optional && e.code === 1) return "";
		const text = e.stderr || e.message || "";
		if (remote && args.includes("push")) {
			const rejection = githubRejection(text);
			if (rejection) throw new RemoteError(rejection, 409);
		}
		if (args.includes("merge") && args.includes("--ff-only")) {
			// Extract only the indented file lists from Git's local overwrite diagnostics.
			const lists = text.matchAll(/would be (?:overwritten|removed) by merge:\r?\n((?:\t[^\r\n]+\r?\n?)+)/g);
			const paths = Array.from(lists, match => match[1].trimEnd().split(/\r?\n/)).flat();
			if (paths.length) {
				const names = paths.slice(0, 20).map(path => path.slice(1, 513));
				if (paths.length > names.length) names.push("…");
				throw new RemoteError("工作区内容与远端更新冲突，请先处理以下文件再拉取：\n" + names.join("\n"), 409);
			}
		}
		if (/couldn't find remote ref refs\/heads\//i.test(text))
			throw new RemoteError("远端分支不存在。首次发布可推送创建同名分支，或抓取后重新选择上游", 409);
		if (/could not resolve (host|proxy)/i.test(text)) throw new RemoteError("无法解析远端或代理地址，请检查服务端 DNS 和代理设置");
		if (/certificate (problem|verify failed)|SSL certificate|server certificate/i.test(text))
			throw new RemoteError("远端 TLS 证书校验失败，请检查服务端信任的证书和系统时间");
		if (/GH013|GH006|protected branch|push protection|repository rule violations/i.test(text))
			throw new RemoteError("远端仓库规则或分支保护拒绝推送，请检查目标分支的推送限制", 409);
		const status = text.match(/(?:HTTP(?:\/\d(?:\.\d)?)? |returned error: )([45]\d\d)\b/i)?.[1];
		if (/non-fast-forward|fetch first|rejected|stale info|not possible to fast-forward/i.test(text))
			throw new RemoteError("远端已变化或拒绝操作，请先抓取并检查分支差异", 409);
		if (remote && (status === "403" || /write access to repository not granted|permission to .* denied to /i.test(text)))
			throw new RemoteError("认证失败，远端拒绝访问。请检查账号、令牌的仓库范围和读写权限", 422);
		if (status === "404" || /repository .*not found|repository not found/i.test(text))
			throw new RemoteError("未找到仓库，请核对地址和访问权限");
		if (status === "401" || /invalid username or token|password authentication is not supported/i.test(text))
			throw new RemoteError("认证失败，请检查用户名和访问令牌是否有效。GitHub 需要使用访问令牌", 422);
		if (status) throw new RemoteError(`Git 传输失败（HTTP ${status}），请检查远端服务和代理设置`);
		if (/GH001|exceeds .*file size limit|large files detected/i.test(text))
			throw new RemoteError("远端拒绝了超出大小限制的文件，请检查待推送的提交", 409);
		if (/RPC failed|unexpected disconnect|remote end hung up|connection reset|HTTP\/2 stream/i.test(text))
			throw new RemoteError("Git 传输中断，请检查服务端网络和代理，抓取核对远端状态后再重试");
		if (/failed to connect|connection refused/i.test(text)) throw new RemoteError("无法连接远端，请检查服务端网络、代理和端口");
		if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) throw new RemoteError("SSH 主机指纹已变化，已阻止连接，请核实后手动处理");
		if (/host key verification|known_hosts/i.test(text)) throw new RemoteError("请先核对 SSH 主机指纹并建立信任");
		if (!e.stderr && /^(SSH 认证失败|认证失败)/.test(text)) throw new RemoteError(text, 422);
		if (!e.stderr && /^HTTP 认证/.test(text)) throw new RemoteError(text);
		if (remote && protocol(remote.url) === "ssh" && /permission denied|publickey|passphrase|agent refused/i.test(text))
			throw new RemoteError("SSH 认证失败，请检查密钥是否已加载、公钥是否已添加到远端以及仓库权限", 422);
		if (remote && /authentication failed|could not read (?:username|password)|terminal prompts disabled|access denied|invalid credentials/i.test(text)) {
			throw new RemoteError("认证失败，请检查仓库权限、SSH Agent 或系统凭据管理器", 422);
		}
		if (/deadline|timed out/i.test(text)) throw new RemoteError("操作超时，请先抓取核对远端状态再重试");
		throw new RemoteError("Git 操作失败，请检查地址、网络、权限和分支状态");
	}
}

function git(dir: string, ...args: string[]) {
	return run(["-C", dir, ...args]);
}

async function config(dir: string, key: string) {
	const raw = await run(["-C", dir, "config", "-z", "--get-all", key], true);
	return raw.split("\0").slice(0, -1);
}

async function savedAuth(dir: string) {
	const value = (await config(dir, "toolbox.remoteAuth")).at(-1);
	if (!value) return undefined;
	const [ssh, helper, key] = value.split(":");
	return authOptions({ssh, helper, key});
}

async function saveAuth(dir: string, auth: Auth) {
	await git(dir, "config", "--local", "--replace-all", "toolbox.remoteAuth", [auth.ssh, auth.helper, auth.key].filter(Boolean).join(":"));
}

async function systemHelper(dir: string) {
	const entries = await config(dir, "credential.helper");
	return entries.slice(entries.lastIndexOf("") + 1).find(name => helpers.includes(name)) || "";
}

function sshChoice(repo: string, name: string, url: string) {
	const selected = choice(repo, name, url);
	if (!selected.startsWith("ssh:")) return;
	const [, ssh, key] = selected.split(":");
	return authOptions({ssh, key, helper:"none"});
}

async function transfer(dir: string, url: string, body: Body, admin: boolean, repo: string | undefined, ...args: string[]) {
	const transport = protocol(url);
	if (!transport) throw new RemoteError("远端地址不受支持");
	const http = transport === "https" || transport === "http";
	const credentials = body.credentials as Body | undefined;
	const insecureConfirmed = body.insecureConfirmed === true || credentials?.insecureConfirmed === true;
	if (!http && credentials) throw new RemoteError("仅 HTTP 或 HTTPS 可使用账号密码");
	let auth = temporary;
	let selection = "anonymous";
	let helper = "";
	if (transport === "ssh") {
		if (!admin) throw new RemoteError("服务端 SSH 身份仅供 root 使用，请改用 HTTP 或 HTTPS 单次认证", 403);
		const selected = body.auth != null ? authOptions(body.auth) :
			(repo && body.action !== "add" ? sshChoice(repo, String(body.remote), url) : undefined) ?? (repo ? await savedAuth(dir) : undefined);
		if (!selected) throw new RemoteError("请选择 SSH 认证方式", 428);
		auth = selected;
	} else if (http) {
		if (!credentials && body.selection !== "anonymous") {
			if (!admin) throw new RemoteError("请选择匿名访问或输入本次凭据", 428);
			selection = matchAccount(url, body.selection, body.action === "add" ? undefined : repo, String(body.remote));
		}
		if (transport === "http" && (credentials || selection !== "anonymous") && !insecureConfirmed)
			throw new RemoteError("HTTP 认证需要先确认明文传输风险");
		if (selection === "system") {
			const configured = repo && await savedAuth(dir);
			helper = configured && helpers.includes(configured.helper) ? configured.helper : await systemHelper(dir);
		}
	}
	const mode = transport === "ssh" && auth.ssh === "agent" ? "agent" : transport;
	const options = ["--toolbox-remote=" + mode, "-C", dir, "-c", "credential.helper=", "-c", "core.askPass=",
		"-c", "http.sslVerify=true", "-c", "http.followRedirects=false", "-c", "submodule.recurse=false"];
	const remote = {url, auth, admin, selection, credentials, insecureConfirmed, systemHelper:helper, credentialUsed:false, identityStatus:undefined as string | undefined};
	const stdout = await run([...options, ...args], false, remote);
	const result = {authenticated: http ? remote.credentialUsed : null};
	// Defer persistence until clone registration, URL replacement or the whole operation succeeds.
	async function persist(id: string, name: string, path: string) {
		if (!admin) return;
		try {
			if (transport === "ssh" && body.auth != null) {
				if (body.bind !== false) saveChoice(id, name, url, "ssh:" + auth.ssh + ":" + (auth.key ?? ""));
				if (body.isDefault === true) await saveAuth(path, auth);
			} else if (http && credentials?.remember === true) {
				// Anonymous reads say nothing about the identity. Preserve the user's explicit
				// choice unless the provider actually rejected it. Never repeat the Git action.
				if (!remote.credentialUsed && remote.identityStatus === "invalid") {
					body.authStatus = "invalid";
					body.authWarning = "Git 操作已成功，但 GitHub 拒绝了令牌或账号不匹配。凭证未保存。";
					return;
				}
				const verified = remote.credentialUsed || remote.identityStatus === "verified";
				selection = rememberAccount(url, credentials, insecureConfirmed, verified);
				if (body.bind !== false) saveChoice(id, name, url, selection);
				body.authStatus = verified ? "verified" : "unverified";
			} else if (http && !credentials && selection !== "anonymous") {
				if (remote.credentialUsed) markVerified(selection, url);
				if (body.bind !== false && body.selection && body.selection !== "auto") {
					saveChoice(id, name, url, selection);
					body.authStatus = "bound";
				}
			}
		} catch (error) {
			body.authWarning = "Git 操作已成功，但保存身份失败。" + (error instanceof RemoteError ? error.message : "请检查系统凭据管理器");
		}
	}
	return {stdout, result, persist};
}

// Check both directions before writing a remote. pushInsteadOf can change only the push URL.
async function checkMapping(dir: string, url: string) {
	const rewrites = await run(["-C", dir, "config", "-z", "--get-regexp", "^url[.].*[.]pushinsteadof$"], true);
	if (await git(dir, "ls-remote", "--get-url", "--", url) !== url ||
		rewrites.split("\0").some(entry => entry && url.startsWith(entry.slice(entry.indexOf("\n") + 1))))
		throw new RemoteError("Git 配置会改写此地址，请先检查 URL 映射");
}

async function clone(body: Body, admin: boolean) {
	const url = checkedUrl(body.url);
	if (protocol(url) === "http" && body.insecureConfirmed !== true && (body.credentials as Body)?.insecureConfirmed !== true)
		throw new RemoteError("HTTP 克隆需要先确认明文传输风险");
	const path = field(body.path);
	if (!files.isAbsolute(path) || /^[/\\]{2}/.test(path) || files.existsSync(path)) {
		throw new RemoteError("请填写尚不存在的服务端目标目录绝对路径");
	}
	const dir = files.dirname(path);
	if (!files.existsSync(dir) || !files.statSync(dir).isDirectory()) throw new RemoteError("目标父目录不存在");
	await checkMapping(dir, url);
	const operation = await transfer(dir, url, body, admin, undefined, "clone", "--no-local", "--no-recurse-submodules", "--origin", "origin", "--", url, path);
	try {
		const repo = await createGitRepo({path});
		await operation.persist(repo.id, "origin", path);
		return repo;
	} catch {
		throw new RemoteError("克隆已完成，但保存设置或登记失败，请手动添加目标目录");
	}
}

export async function remoteInfo(dir: string, name: string, repo?: string) {
	const urls = await config(dir, "remote." + name + ".url");
	const url = urls[0];
	if (urls.length !== 1 || !url || !protocol(url)) return {name, url: null};
	// Refuse rewritten URLs and distinct/multiple push targets. The confirmed destination must be unambiguous.
	const fetch = await git(dir, "remote", "get-url", "--all", name);
	const push = await git(dir, "remote", "get-url", "--push", "--all", name);
	if (fetch !== url || push !== url || (await config(dir, "remote." + name + ".vcs")).length) return {name, url: null};
	if (repo && protocol(url) === "ssh") return {name, url, auth:sshChoice(repo, name, url)};
	return repo && /^https?:/.test(url) ? {name, url, ...accountDetails(repo, name, url)} : {name, url};
}

async function headState(dir: string) {
	const current = (await run(["-C", dir, "symbolic-ref", "-q", "HEAD"], true)).replace(/^refs\/heads\//, "");
	const head = await run(["-C", dir, "rev-parse", "-q", "--verify", "HEAD"], true);
	return {current, head};
}

async function state(dir: string, admin: boolean, repo: string) {
	const names = (await git(dir, "remote")).split("\n").filter(name => remoteName.test(name));
	const remotes = await Promise.all(names.map(name => remoteInfo(dir, name, admin ? repo : undefined)));
	const refs = await readPushRefs(dir);
	const {current, head} = refs.current ? refs : await headState(dir);
	const {tracking, upstream} = refs;
	const branches = refs.branches.filter(b => names.includes(b.remote));
	const preferred = (current && (await config(dir, `branch.${current}.pushRemote`)).at(-1))
		|| (await config(dir, "remote.pushDefault")).at(-1) || "";
	// A configured but unsupported destination must not silently fall back to another remote.
	const pushRemote = !preferred || remoteName.test(preferred) ? preferred : null;
	const pushState = await readPushState(dir, {...refs, branches});
	const auth = admin ? await savedAuth(dir) : undefined;
	return {current, head, upstream, ...pushState, remotes, branches, tracking, pushRemote,
		auth: admin ? auth ?? defaults : temporary, hasAuth: !!auth, systemHelper: admin ? await systemHelper(dir) : ""};
}

async function checkedBranch(dir: string, value: unknown) {
	const branch = field(value);
	if (branch.startsWith("-") || branch === "HEAD" || branch === "@" || branch.includes("@{")) throw new RemoteError("分支名不合法");
	await git(dir, "check-ref-format", "refs/heads/" + branch);
	return branch;
}

const sshActions = ["sshList", "sshGenerate", "sshLoad", "sshRemove", "sshForget", "sshScan", "sshTrust"];
function manage(body: Body) {
	const ssh = sshActions.includes(String(body.action));
	if (body.action === "sshScan" || body.action === "sshTrust") {
		if (protocol(field(body.url)) !== "ssh") throw new RemoteError("请检查 SSH 地址");
	}
	try { return gitAuth(ssh ? "ssh" : "credential", body); }
	catch (error) { throw new RemoteError(error instanceof Error ? error.message : "认证设置失败"); }
}
async function change(dir: string, body: Body, admin: boolean, repo: string) {
	const {action} = body;
	if (action === "auth") return saveAuth(dir, authOptions(body.auth));
	if (sshActions.slice(0,5).includes(String(action))) return manage(body);
	const name = field(body.remote);
	if (!remoteName.test(name)) throw new RemoteError("远端名不合法");
	if (action === "add" || action === "edit") {
		const edit = action === "edit";
		const url = checkedUrl(edit ? body.newUrl : body.url);
		if (edit) {
			if (!body.url || (await remoteInfo(dir, name)).url !== body.url) throw new RemoteError("远端地址已变化，请刷新", 409);
			if ((await config(dir, "remote." + name + ".pushurl")).length)
				throw new RemoteError("此远端单独配置了推送地址，请先在 Git 中处理", 409);
		} else if ((await git(dir, "remote")).split("\n").includes(name)) {
			throw new RemoteError("已有同名远端", 409);
		}
		await checkMapping(dir, url);
		const verified = edit || body.verify === true
			? await transfer(dir, url, body, admin, repo, "ls-remote", "--", url, "HEAD") : undefined;
		if (edit && (await remoteInfo(dir, name)).url !== body.url) throw new RemoteError("远端地址已变化，请刷新", 409);
		await git(dir, "remote", edit ? "set-url" : "add", "--", name, url);
		if (!edit || body.url !== url) saveChoice(repo, name, url, "auto");
		await verified?.persist(repo, name, dir);
		return verified?.result;
	}
	const {url} = await remoteInfo(dir, name);
	if (!url || body.url !== url) throw new RemoteError("地址不受支持或已变化，请刷新后检查远端配置", 409);
	if (action === "remove") {
		if (body.confirm !== name) throw new RemoteError("请确认要移除的远端");
		await git(dir, "remote", "remove", "--", name);
		saveChoice(repo, name, url, "auto");
		return;
	}
	if (action === "selectAccount" || action === "promote") return chooseAccount(repo, name, url, body);
	if (["credentialSave", "credentialClear", "sshScan", "sshTrust"].includes(String(action))) {
		const result = manage(body);
		if (action === "credentialClear") forgetLegacyChoice(url);
		return result;
	}
	const execute = (...args: string[]) => transfer(dir, url, body, admin, repo, "-c", "remote." + name + ".mirror=false", ...args);
	const network = async (...args: string[]) => {
		const operation = await execute(...args);
		await operation.persist(repo, name, dir);
		if (action === "test" || action === "checkPush") return operation.result;
	};
	if (action === "test") return network("ls-remote", "--", name, "HEAD");
	// Concurrent workers own disjoint refs/remotes/<name>/ namespaces. Do not write
	// FETCH_HEAD, shared tags or maintenance files from any of these fetches.
	const fetchBranches = () => execute("fetch", "--prune", "--no-prune-tags", "--no-tags", "--no-write-fetch-head",
		"--no-auto-maintenance", "--no-write-commit-graph", "--no-recurse-submodules", "--refmap=", "--", name,
		`+refs/heads/*:refs/remotes/${name}/*`);
	const preparePull = action === "fetch" && body.pullTarget === true;
	if (action === "fetch" && !preparePull) return (await fetchBranches()).persist(repo, name, dir);
	const checkHead = async () => {
		try { await assertNoOperation(dir); }
		catch { throw new RemoteError("请先完成或中止正在进行的 Git 操作", 409); }
		const {head, current} = await headState(dir);
		if (!current || !head || current !== body.current || head !== body.head) throw new RemoteError("当前分支或提交已变化，请刷新", 409);
		return {head, current};
	};
	if (action === "setPushRemote") {
		const {current} = await checkHead();
		return git(dir, "config", "--local", "--replace-all", `branch.${current}.pushRemote`, name);
	}
	const branch = await checkedBranch(dir, body.branch);
	const remoteRef = `refs/remotes/${name}/${branch}`;
	const target = "refs/heads/" + branch;
	if (action === "delete" || action === "track") {
		const hash = await git(dir, "rev-parse", "--verify", remoteRef);
		if (body.hash !== hash) throw new RemoteError("远程分支已变化，请刷新", 409);
		if (action === "delete") {
			if (body.confirm !== name + "/" + branch) throw new RemoteError("请确认删除的远程分支");
			// Local remote-tracking HEAD may be stale or missing.
			const {stdout} = await execute("ls-remote", "--symref", "--", name, "HEAD", target);
			const lines = stdout.split(/\r?\n/);
			const defaults = lines.filter(line => /^ref: refs\/heads\/[^\s]+\tHEAD$/.test(line));
			if (defaults.length !== 1) throw new RemoteError("无法确认远端默认分支，已停止删除", 409);
			if (defaults[0] === "ref: " + target + "\tHEAD") throw new RemoteError("不能删除远端默认分支", 409);
			if (!lines.includes(hash + "\t" + target)) throw new RemoteError("远端分支已变化或不存在，请先抓取并检查", 409);
			// Recheck the single push destination after the network round trip.
			if ((await remoteInfo(dir, name)).url !== url) throw new RemoteError("远端地址已变化，请刷新后检查远端配置", 409);
			// The lease prevents deleting a branch that advanced since the user inspected it.
			return network("push", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${target}:${hash}`,
				"--", name, ":" + target);
		}
		const local = await checkedBranch(dir, body.local);
		if (body.create === true) return git(dir, "branch", "--track", local, remoteRef);
		if ((await headState(dir)).current !== local) throw new RemoteError("当前分支已变化，请刷新", 409);
		return git(dir, "branch", "--set-upstream-to=" + remoteRef, "--", local);
	}
	if (!preparePull && action !== "mergeFetched" && action !== "push" && action !== "checkPush" && action !== "pull") throw new RemoteError("不支持此远端操作");
	const {head, current} = await checkHead();
	const upstream = await git(dir, "for-each-ref", "--format=%(upstream)", "refs/heads/" + current);
	const oneTime = body.temporary === true;
	const destination = name + "/" + branch;
	if (oneTime && body.confirm !== destination) throw new RemoteError("请确认临时操作的远端分支");
	if (!oneTime && upstream !== remoteRef && (upstream || current !== branch)) throw new RemoteError("请先设置对应的上游分支");
	if (action === "push" || action === "checkPush") {
		const preview = action === "checkPush";
		if (!preview && body.confirm !== destination) throw new RemoteError("请确认推送目标");
		// Push the exact object the user confirmed, even if an external process moves HEAD.
		const result = await network("push", ...(preview ? ["--dry-run", "--no-verify"] : []),
			"--no-follow-tags", "--recurse-submodules=no", "--", name, `${head}:${target}`);
		if (preview) return result;
		if (!oneTime && !upstream) {
			try { await git(dir, "branch", "--set-upstream-to=" + remoteRef, "--", current); }
			catch { throw new RemoteError("推送已成功，请抓取后手动设置上游分支"); }
		}
		return;
	}
	if (!oneTime && !upstream) throw new RemoteError("请先设置上游分支");
	const fetchedBranches = action === "mergeFetched" ? undefined : await fetchBranches();
	await checkHead();
	// A deleted branch may still match a descendant or a symbolic reference.
	const [ref, fetched, sym] = (await git(dir, "for-each-ref", "--count=1", "--format=%(refname)%00%(objectname)%00%(symref)", remoteRef)).split("\0");
	if (ref !== remoteRef || !fetched || sym) throw new RemoteError(`远端分支不存在：${destination}，请刷新后重新选择`, 409);
	if (preparePull) {
		await fetchedBranches!.persist(repo, name, dir);
		return {fetched, url};
	}
	// A second client may have advanced the tracking branch while the remaining
	// remotes were being fetched. Only merge the exact tip selected by this batch.
	if (action === "mergeFetched" && body.fetched !== fetched)
		throw new RemoteError("远端分支已变化，请重新拉取", 409);
	const [ahead, behind] = (await git(dir, "rev-list", "--left-right", "--count", head + "..." + fetched)).split(/\s+/).map(Number);
	if (ahead && behind) {
		const base = await run(["-C", dir, "merge-base", head, fetched], true);
		const reason = base ? "分支已分叉" : "没有共同历史";
		throw new RemoteError(`${reason}，无法快进。本地 ${current} 独有 ${ahead} 个提交，远程 ${destination} 独有 ${behind} 个提交。已保留本地提交，请核对后手动处理`, 409);
	}
	if (behind) {
		await checkHead();
		await git(dir, "-c", "submodule.recurse=false", "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", fetched);
	}
	await fetchedBranches?.persist(repo, name, dir);
}

// Read tests use the effective fetch URL. A separate push URL never receives
// test credentials. Multiple fetch targets are ambiguous and are skipped.
async function fetchTarget(dir: string, name: string) {
	try {
		const url = await git(dir, "remote", "get-url", "--all", name);
		if (/^(?:https?:|ssh:|[\w.-]+@)/.test(url) && protocol(url)) return url;
	} catch {
		// A remote may be removed while the dialog is open.
	}
}

async function credentialTargets() {
	const targets = [];
	for (const repo of listGitRepos()) {
		let names: string[];
		try {
			names = (await git(repo.path, "remote")).split("\n").filter(name => remoteName.test(name));
		} catch {
			// A removed directory should not prevent testing other repositories.
			continue;
		}
		for (const remote of names) {
			const url = await fetchTarget(repo.path, remote);
			if (!url) continue;
			let legacyUser = url.startsWith("https://") ? gitAuth("credential", {action: "legacyUser", url}) : null;
			if (legacyUser && (await remoteInfo(repo.path, remote)).url !== url) legacyUser = null;
			const selection = choice(repo.id, remote, url);
			targets.push({repoId: repo.id, repoName: repo.name, remote, url,
				selection: selection === "auto" || selection.startsWith("ssh:") ? undefined : selection,
				legacyUser: typeof legacyUser === "string" ? legacyUser : undefined});
		}
	}
	return targets;
}

async function probeCredential(body: Body) {
	const url = field(body.url);
	const ssh = body.key != null;
	const transport = ssh ? "ssh" : url.startsWith("http://") ? "http" : "https";
	if ((body.id != null || body.draft != null) === ssh || protocol(url) !== transport) {
		throw new RemoteError(ssh ? "请指定 SSH 密钥和 SSH 仓库地址" : "请指定账号和不含登录信息的 HTTP 或 HTTPS 仓库地址");
	}
	if (transport === "http" && body.insecureConfirmed !== true) throw new RemoteError("HTTP 认证需要先确认明文传输风险");
	const identity = ssh ? {} : accountForTest(body.id, url, body.draft as Body | undefined);
	const auth = ssh ? authOptions({ssh: "key", key: body.key, helper: "none"}) : temporary;
	if (body.repoId != null || body.remote != null) {
		const name = field(body.remote);
		if (!remoteName.test(name)) throw new RemoteError("远端名不合法");
		const repo = getGitRepo(field(body.repoId));
		if (await fetchTarget(repo.path, name) !== url) {
			throw new RemoteError("远端地址已变化，请刷新并重新选择仓库", 409);
		}
	}
	// No selection, helper or remembered secret is updated by this read-only operation.
	const probe = {url, admin: true, auth, ...identity, insecureConfirmed:body.insecureConfirmed === true, probe: true, credentialUsed: false};
	await run(["--toolbox-remote=" + transport, "-c", "credential.helper=", "-c", "core.askPass=",
		"-c", "http.sslVerify=true", "-c", "http.followRedirects=false", "ls-remote", "--", url, "HEAD"], false, probe);
	if (probe.credentialUsed && !ssh && !body.draft && typeof body.id === "string") markVerified(body.id, url);
	return {authenticated: ssh ? null : probe.credentialUsed};
}

async function credentialRequest(req: RouteRequest) {
	if (req.gitAdmin !== true) return Result.error(403, "仅 root 可测试服务端 Git 凭据");
	try {
		return Result.ok(req.method === "GET" ? await credentialTargets() : await probeCredential((req.body ?? {}) as Body));
	} catch (error) {
		if (error instanceof RemoteError) return Result.error(error.code, error.message);
		return Result.error(400, "仓库不可用，请重新选择或手动输入地址");
	}
}

async function request(req: RouteRequest, sshOnly = false) {
	// The account gate sets this on the request, outside the user-controlled body.
	const admin = req.gitAdmin;
	if (typeof admin !== "boolean") return Result.error(403, "需要 Git 使用权限");
	try {
		const body = (req.body ?? {}) as Body;
		delete body.authWarning;
		delete body.authStatus;
		if (!admin && (sshOnly || body.auth != null || (body.selection != null && !["auto","anonymous"].includes(String(body.selection))) || (body.credentials as Body)?.remember === true ||
			["auth", "credentialSave", "credentialClear", "selectAccount", "promote", ...sshActions].includes(String(body.action)))) {
			return Result.error(403, "仅 root 可管理服务端 Git 凭据和 SSH 密钥");
		}
		if (sshOnly) {
			if (!sshActions.includes(String(body.action))) throw new RemoteError("不支持此 SSH 操作");
			return Result.ok(manage(body));
		}
		if (!req.params.id) {
			const repo = await clone(body, admin);
			return Result.ok({...repo, authStatus: body.authStatus, authWarning: body.authWarning});
		}
		const repo = getGitRepo(req.params.id);
		const dir = await resolveWorktree(repo.path, req.query.worktree);
		if (req.method === "GET") return Result.ok(await state(dir, admin, req.params.id));
		const result = await change(dir, body, admin, req.params.id);
		if (body.action === "add" || body.action === "edit" || body.action === "remove") await rememberRemotes(repo);
		if (body.authWarning || body.authStatus) return Result.ok({...(typeof result === "object" ? result : {}), authStatus: body.authStatus, authWarning: body.authWarning});
		return Result.ok(result);
	} catch (error) {
		if (error instanceof RemoteError) return Result.error(error.code, error.message);
		return Result.error(400, "无法访问仓库或工作树，请检查目录和权限");
	}
}

export function registerGitRemote(router: Router) {
	router.get("/credential-targets", credentialRequest);
	router.post("/credential-test", credentialRequest);
	router.get("/credentials", credentials);
	router.post("/credentials", credentials);
	router.get("/access", async req => typeof req.gitAdmin !== "boolean" ? Result.error(403, "需要 Git 使用权限")
		: Result.ok({local: req.localRoot === true, system: req.gitAdmin, credentials: req.gitAdmin}));
	router.post("/ssh", req => request(req, true));
	router.post("/clone", req => request(req));
	router.get("/repos/:id/remote", req => request(req));
	router.post("/repos/:id/remote", req => request(req));
}
