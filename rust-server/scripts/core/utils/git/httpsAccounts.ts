import {httpsOrigin, matchesHttpsRepository} from "../../../../../shared/gitHttpsOrigin.js";
import {gitAuth, randomUUID} from "../../../storage/git.js";
import {getVaultDb} from "../vaultDb.js";
import type {RouteRequest} from "../../router.js";
import {Result} from "../../entity/Result.js";

export class RemoteError extends Error {
	constructor(message: string, readonly code = 400) { super(message); }
}

type Row = {verified: number; id: string; origin: string; username: string; is_default: number; uses: number; test_url: string};
type Body = Record<string, unknown>;

function service(value: unknown) {
	const origin = typeof value === "string" && httpsOrigin(value);
	if (!origin) throw new RemoteError("请填写有效的 HTTP 或 HTTPS 服务地址，例如 https://gitee.com");
	return origin;
}

export function originOf(url: string) {
	return httpsOrigin(url.slice(0, url.indexOf("/", url.indexOf("://") + 3)));
}

function vault(action: string, url: string, fields: Body = {}) {
	try { return gitAuth("credential", {...fields, action, url}); }
	catch (error) { throw new RemoteError(error instanceof Error ? error.message : "系统凭据操作失败"); }
}

function accounts(originFilter?: string) {
	const sql = "SELECT a.*, (SELECT COUNT(*) FROM git_https_choice c WHERE c.selection=a.id) AS uses " +
		"FROM git_https_account a " + (originFilter ? "WHERE origin=? " : "") + "ORDER BY origin,is_default DESC,username";
	const rows = getVaultDb().prepare(sql).all(...(originFilter ? [originFilter] : [])) as Row[];
	return rows.map(({id, origin, username, is_default, uses, test_url, verified}) => ({
		...(!originFilter && test_url ? {testUrl: test_url} : {}),
		id, origin, username, verified: verified === 1, isDefault: is_default === 1, uses,
		available: vault("accountAvailable", origin, {id}) === true
	}));
}

function find(id: unknown) {
	if (typeof id !== "string") throw new RemoteError("请选择账号");
	const row = getVaultDb().prepare("SELECT * FROM git_https_account WHERE id=?").get(id) as Row | undefined;
	if (!row) throw new RemoteError("账号已删除，请刷新后重试", 409);
	return row;
}

function accountUsername(value: unknown) {
	const username = typeof value === "string" ? value.trim() : "";
	if (!username || username.length > 256 || /[:\x00-\x1f\x7f]/.test(username)) throw new RemoteError("请填写有效的用户名");
	return username;
}

export function accountForTest(id: unknown, url: string, draft?: Body) {
	const row = id == null ? undefined : find(id);
	const origin = originOf(url);
	if ((row && row.origin !== origin) || (draft && service(draft.origin) !== origin))
		throw new RemoteError("测试仓库必须与账号属于同一服务");
	if (!draft) {
		if (!row) throw new RemoteError("请选择账号");
		return {selection: row.id};
	}
	const username = accountUsername(draft.username);
	const password = draft.password ?? "";
	if (typeof password !== "string" || (!password && !row)) throw new RemoteError("请填写密码或访问令牌");
	return {selection: row?.id, credentials: {username, password}};
}

function write(body: Body, legacyUrl?: string, verified = false) {
	const db = getVaultDb();
	return db.transaction(() => {
		const old = body.id == null || body.id === "" ? undefined : find(body.id);
		if (body.action === "delete" && old) {
			db.prepare("DELETE FROM git_https_choice WHERE selection=?").run(old.id);
			db.prepare("DELETE FROM git_https_account WHERE id=?").run(old.id);
			vault("accountDelete", old.origin, {id: old.id});
			return {id: old.id};
		}
		if (body.action === "default" && old) {
			if (!vault("accountAvailable", old.origin, {id: old.id})) throw new RemoteError("请先补全此账号的凭据");
			db.prepare("UPDATE git_https_account SET is_default=0 WHERE origin=?").run(old.origin);
			db.prepare("UPDATE git_https_account SET is_default=1 WHERE id=?").run(old.id);
			return {id: old.id};
		}
		if (body.action !== "save") throw new RemoteError("请选择有效的账号操作");
		const origin = service(body.origin ?? old?.origin);
		if (origin.startsWith("http:") && body.insecureConfirmed !== true) throw new RemoteError("HTTP 认证需要先确认明文传输风险");
		if (old && old.origin !== origin) throw new RemoteError("编辑账号不能变更服务地址");
		const username = accountUsername(body.username);
		// Older clients omit testUrl. An explicit empty string clears the saved address.
		const address = body.testUrl === undefined ? old?.test_url ?? "" : body.testUrl;
		if (typeof address !== "string") throw new RemoteError("测试仓库地址格式错误");
		const testUrl = address.trim();
		if (testUrl && !matchesHttpsRepository(testUrl, origin)) {
			throw new RemoteError("请填写同一 HTTP 或 HTTPS 服务下的仓库地址，不含登录信息或查询参数");
		}
		const id = old?.id ?? randomUUID();
		if (db.prepare("SELECT id FROM git_https_account WHERE origin=? AND username=? AND id<>?").get(origin, username, id)) {
			throw new RemoteError("该服务下已有同名账号，请编辑已有账号", 409);
		}
		if (!legacyUrl && !old && !body.password) throw new RemoteError("请填写密码或访问令牌");
		const isDefault = body.isDefault === true || (body.isDefault === undefined && old?.is_default === 1);
		if (isDefault) db.prepare("UPDATE git_https_account SET is_default=0 WHERE origin=?").run(origin);
		db.prepare("INSERT INTO git_https_account(id,origin,username,is_default,test_url,verified) VALUES(?,?,?,?,?,?) " +
			"ON CONFLICT(id) DO UPDATE SET username=excluded.username,is_default=excluded.is_default,test_url=excluded.test_url,verified=excluded.verified")
			.run(id, origin, username, isDefault ? 1 : 0, testUrl,
				verified || (old?.verified && username === old.username && !body.password) ? 1 : 0);
		// Keep secrets outside SQLite. Do the vault write last so its failure rolls back metadata.
		vault(legacyUrl ? "accountPromote" : "accountSave", legacyUrl ?? origin, {id, username, password: body.password});
		return {id};
	})();
}

export async function credentials(req: RouteRequest) {
	if (req.gitAdmin !== true) return Result.error(403, "仅 root 可管理服务端 Git 凭据");
	try {
		return Result.ok(req.method === "GET" ? accounts() : write((req.body ?? {}) as Body));
	} catch (error) {
		if (error instanceof RemoteError) return Result.error(error.code, error.message);
		return Result.error(400, "无法更新 Git 凭据，请刷新后重试");
	}
}

// Never use a choice for another clone, another remote, or a changed URL.
export function choice(repo: string, remote: string, url: string) {
	const row = getVaultDb().prepare("SELECT selection FROM git_https_choice WHERE repo=? AND remote=? AND url=?")
		.get(repo, remote, url) as {selection: string} | undefined;
	return row?.selection ?? "auto";
}

export function accountDetails(repo: string, remote: string, url: string) {
	const origin = originOf(url);
	const legacyUser = url.startsWith("https://") && vault("legacyUser", url);
	return {saved: !!legacyUser, https: {origin, selection: choice(repo, remote, url), accounts: accounts(origin),
		legacyUser: typeof legacyUser === "string" ? legacyUser : undefined}};
}

export function chooseAccount(repo: string, remote: string, url: string, body: Body) {
	const origin = originOf(url);
	if (!origin) throw new RemoteError("仅 HTTP 或 HTTPS 支持选择账号");
	if (body.action === "promote") {
		const username = vault("legacyUser", url);
		if (!username) throw new RemoteError("当前地址没有已保存的凭据");
		return write({action: "save", origin, username, isDefault: true}, url);
	}
	const {selection} = body;
	if (selection !== "auto" && selection !== "system") {
		const row = find(selection);
		if (row.origin !== origin) throw new RemoteError("只能指定当前服务下的账号");
		if (!vault("accountAvailable", origin, {id: row.id})) throw new RemoteError("请先补全此账号的凭据");
	}
	saveChoice(repo, remote, url, String(selection));
}

export function saveChoice(repo: string, remote: string, url: string, selection: string) {
	const db = getVaultDb();
	if (selection === "auto") {
		db.prepare("DELETE FROM git_https_choice WHERE repo=? AND remote=?").run(repo, remote);
		return;
	}
	db.prepare("INSERT OR REPLACE INTO git_https_choice(repo,remote,url,selection) VALUES(?,?,?,?)")
		.run(repo, remote, url, selection);
}

export function forgetLegacyChoice(url: string) {
	getVaultDb().prepare("DELETE FROM git_https_choice WHERE url=? AND selection='legacy'").run(url);
}

export function markVerified(id: string, url: string) {
	getVaultDb().prepare("UPDATE git_https_account SET verified=1 WHERE id=? AND origin=? AND verified=0").run(id, originOf(url));
}

export function rememberAccount(url: string, input: Body, insecureConfirmed: boolean, verified: boolean) {
	return write({action:"save", origin:originOf(url), username:input.username, password:input.password,
		isDefault:input.isDefault, testUrl:url, insecureConfirmed}, undefined, verified).id;
}

export function matchAccount(url: string, requested: unknown, repo?: string, remote?: string) {
	const origin = originOf(url);
	const selection = requested != null && requested !== "auto" ? requested : repo && remote ? choice(repo, remote, url) : "auto";
	if (selection === "system" || selection === "anonymous") return selection;
	if (selection !== "auto" && selection !== "legacy") {
		const account = find(selection);
		if (account.origin !== origin) throw new RemoteError("账号与远端不匹配，请重新选择");
		return account.id;
	}
	// An old exact-URL secret is an existing choice. Never fall through if it is rejected.
	if (url.startsWith("https://") && vault("legacyUser", url)) return "legacy";
	if (selection === "legacy") throw new RemoteError("原地址凭据已失效，请重新选择", 422);
	const row = getVaultDb().prepare("SELECT id FROM git_https_account WHERE origin=? AND is_default=1").get(origin) as {id:string} | undefined;
	if (!row) throw new RemoteError("请选择当前服务的认证方式", 428);
	return row.id;
}
