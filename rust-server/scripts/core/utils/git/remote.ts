import files, {execFile} from "../../../storage/git.js";
import type {Router, RouteRequest} from "../../router.js";
import {Result} from "../../entity/Result.js";
import {assertNoOperation, resolveWorktree} from "./read.js";
import {createGitRepo, getGitRepo} from "./repoStore.js";

type Body = Record<string, unknown>;
type Auth = {ssh: string; helper: string};
const helpers = ["osxkeychain", "manager", "manager-core", "libsecret", "cache"];
const defaults: Auth = {ssh: "agent", helper: "system"};
const remoteName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,126}$/;

class RemoteError extends Error {
	constructor(message: string, readonly code = 400) { super(message); }
}

function field(value: unknown): string {
	if (typeof value !== "string" || !value.trim() || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value)) {
		throw new RemoteError("参数缺失或格式不合法");
	}
	return value.trim();
}

function authOptions(value: unknown): Auth {
	const auth = value as Auth;
	if (!["agent", "system"].includes(auth?.ssh) || !["system", "none", ...helpers].includes(auth?.helper)) {
		throw new RemoteError("不支持此认证方式");
	}
	return {ssh: auth.ssh, helper: auth.helper};
}

function protocol(url: string) {
	// No URL userinfo on HTTPS, no query strings, helper schemes or network shares.
	if (/[\x00-\x1f\x7f?#]/.test(url)) return;
	if (/^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?\/[\w./~+-]+$/.test(url)) return "https";
	if (/^ssh:\/\/(?:[\w.][\w.-]*@)?[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?\/[\w./~+-]+$/.test(url)
		|| /^[\w.][\w.-]*@[A-Za-z0-9][A-Za-z0-9.-]*:[\w./~+-]+$/.test(url)) return "ssh";
	if (files.isAbsolute(url) && !/^[/\\]{2}/.test(url)
		&& files.existsSync(files.join(url, "HEAD")) && files.existsSync(files.join(url, "objects"))) return "file";
}

function checkedUrl(value: unknown) {
	const url = field(value);
	if (!protocol(url)) throw new RemoteError("请使用不含密码或令牌的 HTTPS、SSH 地址，或本机裸仓库绝对路径");
	return url;
}

// Never forward raw Git diagnostics. They may contain a configured URL, tokens or server output.
async function run(args: string[], optional = false) {
	try {
		return (await execFile("git", args)).stdout.replace(/\r?\n$/, "");
	} catch (error) {
		const e = error as {code?: number; stderr?: string; message?: string};
		if (optional && e.code === 1) return "";
		const text = e.stderr || e.message || "";
		if (/host key verification|known_hosts/i.test(text)) throw new RemoteError("请先在终端核对 SSH 主机指纹并建立信任");
		if (/permission denied|authentication|username|credential|publickey|403|401/i.test(text)) {
			throw new RemoteError("认证失败，请检查仓库权限、SSH Agent 或系统凭据管理器");
		}
		if (/non-fast-forward|fetch first|rejected|stale info|not possible to fast-forward/i.test(text)) {
			throw new RemoteError("远端已变化或拒绝操作，请先抓取并检查分支差异", 409);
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
	if (!value) return defaults;
	const [ssh, helper] = value.split(":");
	return authOptions({ssh, helper});
}

async function saveAuth(dir: string, auth: Auth) {
	await git(dir, "config", "--local", "--replace-all", "toolbox.remoteAuth", `${auth.ssh}:${auth.helper}`);
}

async function systemHelper(dir: string) {
	const entries = await config(dir, "credential.helper");
	return entries.slice(entries.lastIndexOf("") + 1).find(name => helpers.includes(name)) || "";
}

async function transfer(dir: string, url: string, auth: Auth, ...args: string[]) {
	const transport = protocol(url);
	if (!transport) throw new RemoteError("远端地址不受支持");
	const mode = transport === "ssh" && auth.ssh === "agent" ? "agent" : transport;
	const options = ["--toolbox-remote=" + mode, "-C", dir, "-c", "credential.helper=", "-c", "core.askPass=",
		"-c", "http.sslVerify=true", "-c", "http.followRedirects=false", "-c", "submodule.recurse=false"];
	if (transport === "https") {
		const helper = auth.helper === "system" ? await systemHelper(dir) : auth.helper;
		if (helper && helper !== "none") options.push("-c", "credential.helper=" + helper);
	}
	await run([...options, ...args]);
}

async function clone(body: Body) {
	const url = checkedUrl(body.url);
	const path = field(body.path);
	if (!files.isAbsolute(path) || /^[/\\]{2}/.test(path) || files.existsSync(path)) {
		throw new RemoteError("请填写尚不存在的本机目标目录绝对路径");
	}
	const dir = files.dirname(path);
	if (!files.existsSync(dir) || !files.statSync(dir).isDirectory()) throw new RemoteError("目标父目录不存在");
	const auth = authOptions(body.auth ?? defaults);
	if (await git(dir, "ls-remote", "--get-url", "--", url) !== url) throw new RemoteError("Git 配置会改写此地址，请先检查 URL 映射");
	await transfer(dir, url, auth, "clone", "--no-local", "--no-recurse-submodules", "--origin", "origin", "--", url, path);
	try {
		await saveAuth(path, auth);
		return await createGitRepo({path});
	} catch {
		throw new RemoteError("克隆已完成，但保存设置或登记失败，请手动添加目标目录");
	}
}

async function remoteInfo(dir: string, name: string) {
	const urls = await config(dir, "remote." + name + ".url");
	const url = urls[0];
	if (urls.length !== 1 || !url || !protocol(url)) return {name, url: null};
	// Refuse rewritten URLs and distinct/multiple push targets. The confirmed destination must be unambiguous.
	const fetch = await git(dir, "remote", "get-url", "--all", name);
	const push = await git(dir, "remote", "get-url", "--push", "--all", name);
	if (fetch !== url || push !== url || (await config(dir, "remote." + name + ".vcs")).length) return {name, url: null};
	return {name, url};
}

async function headState(dir: string) {
	const current = (await run(["-C", dir, "symbolic-ref", "-q", "HEAD"], true)).replace(/^refs\/heads\//, "");
	const head = await run(["-C", dir, "rev-parse", "-q", "--verify", "HEAD"], true);
	return {current, head};
}

async function state(dir: string) {
	const {current, head} = await headState(dir);
	const names = (await git(dir, "remote")).split("\n").filter(name => remoteName.test(name));
	const remotes = await Promise.all(names.map(name => remoteInfo(dir, name)));
	const refs = await git(dir, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)%00%(upstream)", "refs/remotes", "refs/heads");
	let upstream = "";
	const branches: Array<{remote: string; branch: string; hash: string}> = [];
	for (const line of refs.split("\n")) {
		const [ref, hash, sym, tracked] = line.split("\0");
		if (ref === "refs/heads/" + current) upstream = tracked;
		if (sym || !ref.startsWith("refs/remotes/")) continue;
		const [, , remote, ...parts] = ref.split("/");
		if (names.includes(remote)) branches.push({remote, branch: parts.join("/"), hash});
	}
	let counts: {ahead: number; behind: number} | null = null;
	if (head && branches.some(b => upstream === `refs/remotes/${b.remote}/${b.branch}`)) {
		const text = await git(dir, "rev-list", "--left-right", "--count", head + "..." + upstream);
		const [ahead, behind] = text.split(/\s+/).map(Number);
		counts = {ahead, behind};
	}
	return {current, head, upstream: upstream.replace(/^refs\/remotes\//, ""), counts, remotes, branches,
		auth: await savedAuth(dir), systemHelper: await systemHelper(dir)};
}

async function checkedBranch(dir: string, value: unknown) {
	const branch = field(value);
	if (branch.startsWith("-") || branch === "HEAD" || branch === "@" || branch.includes("@{")) throw new RemoteError("分支名不合法");
	await git(dir, "check-ref-format", "refs/heads/" + branch);
	return branch;
}

async function change(dir: string, body: Body) {
	const {action} = body;
	if (action === "auth") return saveAuth(dir, authOptions(body.auth));
	const name = field(body.remote);
	if (!remoteName.test(name)) throw new RemoteError("远端名不合法");
	if (action === "add") {
		const url = checkedUrl(body.url);
		await git(dir, "remote", "add", "--", name, url);
		return;
	}
	const {url} = await remoteInfo(dir, name);
	if (!url || body.url !== url) throw new RemoteError("地址不受支持或已变化，请刷新后检查远端配置", 409);
	const auth = await savedAuth(dir);
	const network = (...args: string[]) => transfer(dir, url, auth, "-c", "remote." + name + ".mirror=false", ...args);
	if (action === "test") return network("ls-remote", "--", name, "HEAD");
	if (action === "fetch") {
		return network("fetch", "--prune", "--no-prune-tags", "--no-recurse-submodules", "--refmap=", "--", name,
			`+refs/heads/*:refs/remotes/${name}/*`);
	}
	const branch = await checkedBranch(dir, body.branch);
	const remoteRef = `refs/remotes/${name}/${branch}`;
	const target = "refs/heads/" + branch;
	if (action === "delete" || action === "track") {
		const hash = await git(dir, "rev-parse", "--verify", remoteRef);
		if (body.hash !== hash) throw new RemoteError("远程分支已变化，请刷新", 409);
		if (action === "delete") {
			if (body.confirm !== name + "/" + branch) throw new RemoteError("请确认删除的远程分支");
			// The lease prevents deleting a branch that advanced since the user inspected it.
			return network("push", "--no-follow-tags", "--recurse-submodules=no", `--force-with-lease=${target}:${hash}`,
				"--", name, ":" + target);
		}
		const local = await checkedBranch(dir, body.local);
		if (body.create === true) return git(dir, "branch", "--track", local, remoteRef);
		if ((await headState(dir)).current !== local) throw new RemoteError("当前分支已变化，请刷新", 409);
		return git(dir, "branch", "--set-upstream-to=" + remoteRef, "--", local);
	}
	if (action !== "push" && action !== "pull") throw new RemoteError("不支持此远端操作");
	const checkHead = async () => {
		try { await assertNoOperation(dir); }
		catch { throw new RemoteError("请先完成或中止正在进行的 Git 操作", 409); }
		const {head, current} = await headState(dir);
		if (!current || !head || current !== body.current || head !== body.head) throw new RemoteError("当前分支或提交已变化，请刷新", 409);
		return {head, current};
	};
	const {head, current} = await checkHead();
	const upstream = await git(dir, "for-each-ref", "--format=%(upstream)", "refs/heads/" + current);
	if (upstream !== remoteRef && (upstream || current !== branch)) throw new RemoteError("请先设置对应的上游分支");
	if (action === "push") {
		if (body.confirm !== name + "/" + branch) throw new RemoteError("请确认推送目标");
		// Push the exact object the user confirmed, even if an external process moves HEAD.
		await network("push", "--no-follow-tags", "--recurse-submodules=no", "--", name, `${head}:${target}`);
		if (!upstream) {
			try { await git(dir, "branch", "--set-upstream-to=" + remoteRef, "--", current); }
			catch { throw new RemoteError("推送已成功，请抓取后手动设置上游分支"); }
		}
		return;
	}
	if (!upstream) throw new RemoteError("请先设置上游分支");
	const clean = async () => {
		if (await git(dir, "status", "--porcelain", "--untracked-files=normal")) throw new RemoteError("请先提交或暂存到储藏区，再拉取", 409);
	};
	await clean();
	await network("fetch", "--no-prune", "--no-recurse-submodules", "--refmap=", "--", name, `+${target}:${remoteRef}`);
	await checkHead();
	await clean();
	const fetched = await git(dir, "rev-parse", "--verify", remoteRef);
	const [ahead, behind] = (await git(dir, "rev-list", "--left-right", "--count", head + "..." + fetched)).split(/\s+/).map(Number);
	if (ahead && behind) throw new RemoteError("本地与上游已分叉，无法快进。已保留本地提交，请手动合并", 409);
	await git(dir, "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", fetched);
}

async function request(req: RouteRequest) {
	if (req.localRoot !== true) return Result.error(403, "仅限本机 root 管理 Git 远端");
	try {
		const body = (req.body ?? {}) as Body;
		if (!req.params.id) return Result.ok(await clone(body));
		const dir = await resolveWorktree(getGitRepo(req.params.id).path, req.query.worktree);
		if (req.method === "GET") return Result.ok(await state(dir));
		await change(dir, body);
		return Result.ok();
	} catch (error) {
		if (error instanceof RemoteError) return Result.error(error.code, error.message);
		return Result.error(400, "无法访问仓库或工作树，请检查目录和权限");
	}
}

export function registerGitRemote(router: Router) {
	router.post("/clone", request);
	router.get("/repos/:id/remote", request);
	router.post("/repos/:id/remote", request);
}
