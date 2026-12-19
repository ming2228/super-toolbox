import {z} from "zod";
import crypto from "crypto";
import {createCosAccount, listCosAccounts, updateCosAccount, type CosCustomDomainMap} from "./cosAccountStore.js";
import {applyRenameSuffix} from "./dataShareRename.js";
import type {
	ShareAction,
	ShareCategory,
	ShareDecision,
	ShareInner,
	SharePreviewItem,
} from "./dataShareTypes.js";
import {createJsonEditFile, listJsonEditFiles, updateJsonEditFile} from "./jsonEditStore.js";
import {createMysqlConn, listMysqlConns, updateMysqlConn} from "./mysqlConnStore.js";
import {createRedisAccount, listRedisAccounts, updateRedisAccount} from "./redisAccountStore.js";
import {
	assertValidDialect,
	createConnectionProject,
	createCustomProject,
	getQuickSqlActive,
	listProjects,
	normalizeConnectionFields,
	normalizeName,
	putCustomSchema,
	setQuickSqlActive,
} from "./sqlProjectStore.js";
import {createFolder, createSnippet, updateFolder, updateSnippet} from "./sqlTreeStore.js";
import type {SqlDialect, SqlSchema} from "./sqlTypes.js";
import {vaultEncrypt} from "./vaultCrypto.js";
import {getVaultDb, unixNow} from "./vaultDb.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";

type InnerJson = ShareInner["jsonEdit"][number];
type InnerSql = ShareInner["sqlProjects"][number];
type InnerRedis = ShareInner["redis"][number];
type InnerCos = ShareInner["cos"][number];
const mysqlEndpoint = {
	host: z.string().trim().min(1).max(255),
	port: z.number().int().min(1).max(65535),
	user: z.string().trim().min(1).max(128),
};

const mysqlBackup = z.object({
	...mysqlEndpoint,
	password: z.string(),
	transport: z.object({
		tls: z.boolean().optional(),
		ca: z.string().max(24000).optional(),
		serverPublicKey: z.string().max(8000).optional(),
		ssh: z.object({
			...mysqlEndpoint,
			fingerprint: z.string().regex(/^SHA256:[a-zA-Z0-9+/]{43}$/),
			auth: z.enum(["password", "key"]),
		}).strict().optional(),
	}).strict().optional(),
	settings: z.object({
		readOnly: z.boolean().optional(),
		transaction: z.enum(["auto", "manual"]).optional(),
		switchSchema: z.enum(["auto", "manual", "disabled"]).optional(),
		databases: z.array(z.string()).nullable().optional(),
	}).strict().optional(),
	sshSecret: z.string().min(1).max(48000).optional(),
});

type InnerMysql = ShareInner["mysql"][number];

type CatalogItem =
	| {kind: "json"; sourceId: string; name: string; record: InnerJson}
	| {kind: "sql"; sourceId: string; name: string; record: InnerSql}
	| {kind: "redis"; sourceId: string; name: string; record: InnerRedis}
	| {kind: "cos"; sourceId: string; name: string; record: InnerCos}
	| {kind: "mysql"; sourceId: string; name: string; record: InnerMysql};

function validationError(message: string): Error {
	return Object.assign(new Error(message), {statusCode: 400});
}

function decisionKey(kind: ShareCategory, sourceId: string): string {
	return `${kind}\0${sourceId}`;
}

function catalogInner(inner: ShareInner): CatalogItem[] {
	const items: CatalogItem[] = [];
	for (const record of inner.jsonEdit) {
		items.push({kind: "json", sourceId: record.id, name: record.name, record});
	}
	for (const record of inner.sqlProjects) {
		items.push({kind: "sql", sourceId: record.id, name: record.name, record});
	}
	for (const record of inner.redis) {
		items.push({kind: "redis", sourceId: record.id, name: record.name, record});
	}
	for (const record of inner.cos) {
		items.push({kind: "cos", sourceId: record.id, name: record.name, record});
	}
	for (const record of inner.mysql) {
		items.push({kind: "mysql", sourceId: record.id, name: record.name, record});
	}
	return items;
}

function localNameMap(kind: ShareCategory): Map<string, string> {
	const map = new Map<string, string>();
	if (kind === "json") {
		for (const row of listJsonEditFiles()) map.set(row.name, row.id);
	} else if (kind === "sql") {
		for (const row of listProjects()) map.set(row.name, row.id);
	} else if (kind === "redis") {
		for (const row of listRedisAccounts()) map.set(row.name, row.id);
	} else if (kind === "cos") {
		for (const row of listCosAccounts()) map.set(row.name, row.id);
	} else {
		for (const row of listMysqlConns()) map.set(row.name, row.id);
	}
	return map;
}

function localIdByName(kind: ShareCategory, name: string): string | undefined {
	return localNameMap(kind).get(name);
}

export function previewShareInner(inner: ShareInner): SharePreviewItem[] {
	const names = {
		json: localNameMap("json"),
		sql: localNameMap("sql"),
		redis: localNameMap("redis"),
		cos: localNameMap("cos"),
		mysql: localNameMap("mysql"),
	};
	return catalogInner(inner).map((item) => ({
		kind: item.kind,
		sourceId: item.sourceId,
		name: item.name,
		conflict: names[item.kind].has(item.name),
	}));
}

function parseSqlSchema(schemaJson: string): SqlSchema {
	try {
		return JSON.parse(schemaJson) as SqlSchema;
	} catch {
		throw validationError("schemaJson 格式无效");
	}
}

function parseCosCustomDomain(raw: string): CosCustomDomainMap {
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw validationError("customDomain 格式无效");
		}
		return parsed as CosCustomDomainMap;
	} catch (err) {
		if (err && typeof err === "object" && "statusCode" in err) throw err;
		throw validationError("customDomain 格式无效");
	}
}

function insertSqlTree(projectId: string, project: InnerSql): void {
	const idMap = new Map<string, string>();
	const pending = project.folders.slice();
	while (pending.length > 0) {
		let progressed = false;
		for (let i = 0; i < pending.length; ) {
			const folder = pending[i];
			if (folder.parentId != null && !idMap.has(folder.parentId)) {
				i += 1;
				continue;
			}
			const created = createFolder({
				projectId,
				parentId: folder.parentId == null ? null : idMap.get(folder.parentId)!,
				name: folder.name,
			});
			if (created.sortOrder !== folder.sortOrder) {
				updateFolder(created.id, {sortOrder: folder.sortOrder});
			}
			idMap.set(folder.id, created.id);
			pending.splice(i, 1);
			progressed = true;
		}
		if (!progressed) {
			throw validationError("文件夹父子关系无效");
		}
	}
	for (const snippet of project.snippets) {
		if (snippet.folderId != null && !idMap.has(snippet.folderId)) {
			throw validationError("SQL 所属文件夹无效");
		}
		const created = createSnippet({
			projectId,
			folderId: snippet.folderId == null ? null : idMap.get(snippet.folderId)!,
			name: snippet.name,
			content: snippet.content,
		});
		if (created.sortOrder !== snippet.sortOrder) {
			updateSnippet(created.id, {sortOrder: snippet.sortOrder});
		}
	}
}

function createSqlProject(project: InnerSql, name: string): void {
	const schema = parseSqlSchema(project.schemaJson);
	const dialect = project.dialect as SqlDialect;
	if (project.source === "custom") {
		const created = createCustomProject({name, dialect});
		putCustomSchema(created.id, schema);
		insertSqlTree(created.id, project);
		return;
	}
	if (project.source === "connection") {
		const created = createConnectionProject(
			{
				name,
				dialect,
				host: project.host ?? undefined,
				port: project.port ?? undefined,
				dbName: project.dbName ?? undefined,
				sqlitePath: project.sqlitePath ?? undefined,
				username: project.username,
				password: project.password,
			},
			schema
		);
		insertSqlTree(created.id, project);
		return;
	}
	throw validationError("非法 SQL 项目来源");
}

function overwriteSqlProject(localId: string, project: InnerSql): void {
	const db = getVaultDb();
	const now = unixNow();
	const name = normalizeName(project.name);
	const dialect = assertValidDialect(project.dialect);
	const schemaJson = JSON.stringify(parseSqlSchema(project.schemaJson));
	if (project.source === "connection") {
		const keyMaterial = resolveActiveKeyMaterial();
		const fields = normalizeConnectionFields({
			dialect,
			host: project.host,
			port: project.port,
			dbName: project.dbName,
			sqlitePath: project.sqlitePath,
		});
		db.prepare(
			`UPDATE sql_project SET
				update_at = ?, name = ?, dialect = ?, source = 'connection', schema_json = ?,
				host = ?, port = ?, db_name = ?, sqlite_path = ?, username_enc = ?, password_enc = ?
			WHERE id = ?`
		).run(
			now,
			name,
			dialect,
			schemaJson,
			fields.host,
			fields.port,
			fields.dbName,
			fields.sqlitePath,
			vaultEncrypt(project.username?.trim() ?? "", keyMaterial),
			vaultEncrypt(project.password ?? "", keyMaterial),
			localId
		);
	} else if (project.source === "custom") {
		db.prepare(
			`UPDATE sql_project SET
				update_at = ?, name = ?, dialect = ?, source = 'custom', schema_json = ?,
				host = NULL, port = NULL, db_name = NULL, sqlite_path = NULL,
				username_enc = '', password_enc = ''
			WHERE id = ?`
		).run(now, name, dialect, schemaJson, localId);
	} else {
		throw validationError("非法 SQL 项目来源");
	}

	const active = getQuickSqlActive();
	const activeSnippetInProject =
		active.snippetId != null &&
		db.prepare(`SELECT 1 FROM sql_snippet WHERE id = ? AND project_id = ?`).get(active.snippetId, localId) !=
			null;
	db.prepare(`DELETE FROM sql_snippet WHERE project_id = ?`).run(localId);
	db.prepare(`DELETE FROM sql_folder WHERE project_id = ?`).run(localId);
	if (activeSnippetInProject) {
		setQuickSqlActive({projectId: active.projectId, snippetId: null});
	}
	insertSqlTree(localId, project);
}

function requireLocalId(kind: ShareCategory, name: string): string {
	const id = localIdByName(kind, name);
	if (!id) throw validationError("覆盖目标不存在");
	return id;
}

type ConnectionOverwrite = (kind: "mysql" | "redis", localId: string) => void;

function applyItem(item: CatalogItem, action: ShareAction, writeName: string, onOverwrite?: ConnectionOverwrite): void {
	if (action === "skip") return;

	if (item.kind === "json") {
		if (action === "overwrite") {
			updateJsonEditFile(requireLocalId("json", item.name), {
				name: item.record.name,
				jsonText: item.record.jsonText,
			});
			return;
		}
		createJsonEditFile({
			id: crypto.randomUUID(),
			name: writeName,
			jsonText: item.record.jsonText,
		});
		return;
	}

	if (item.kind === "sql") {
		if (action === "overwrite") {
			overwriteSqlProject(requireLocalId("sql", item.name), item.record);
			return;
		}
		createSqlProject(item.record, writeName);
		return;
	}

	if (item.kind === "redis") {
		const input = {
			name: writeName,
			host: item.record.host,
			port: item.record.port,
			db: item.record.db,
			tls: item.record.tls,
			keyDelimiter: item.record.keyDelimiter,
			username: item.record.username,
			password: item.record.password,
		};
		if (action === "overwrite") {
			const localId = requireLocalId("redis", item.name);
			updateRedisAccount(localId, input);
			const keyMaterial = resolveActiveKeyMaterial();
			getVaultDb()
				.prepare(`UPDATE redis_account SET username_enc = ?, password_enc = ? WHERE id = ?`)
				.run(
					vaultEncrypt(item.record.username?.trim() ?? "", keyMaterial),
					vaultEncrypt(item.record.password ?? "", keyMaterial),
					localId
				);
			onOverwrite?.("redis", localId);
			return;
		}
		createRedisAccount(input);
		return;
	}

	if (item.kind === "cos") {
		const input = {
			name: writeName,
			secretId: item.record.secretId,
			secretKey: item.record.secretKey,
			customDomain: parseCosCustomDomain(item.record.customDomain),
		};
		if (action === "overwrite") {
			const localId = requireLocalId("cos", item.name);
			updateCosAccount(localId, input);
			const keyMaterial = resolveActiveKeyMaterial();
			getVaultDb()
				.prepare(`UPDATE cos_account SET secret_id_enc = ?, secret_key_enc = ? WHERE id = ?`)
				.run(
					vaultEncrypt(item.record.secretId?.trim() ?? "", keyMaterial),
					vaultEncrypt(item.record.secretKey ?? "", keyMaterial),
					localId
				);
			return;
		}
		createCosAccount(input);
		return;
	}

	// 旧版 v1 不含高级配置，覆盖时保持字段缺省，沿用本地设置。
	const parsed = mysqlBackup.safeParse(item.record);
	if (!parsed.success) throw validationError("MySQL 连接配置无效");
	const {transport, settings, sshSecret} = parsed.data;
	if ((transport === undefined) !== (settings === undefined) || Boolean(transport?.ssh) !== Boolean(sshSecret)) {
		throw validationError("MySQL 连接配置或 SSH 凭据不完整");
	}
	const input = {name: writeName, ...parsed.data};
	if (action === "overwrite") {
		const localId = requireLocalId("mysql", item.name);
		updateMysqlConn(localId, input);
		onOverwrite?.("mysql", localId);
		return;
	}
	createMysqlConn(input);
}

function writeNameFor(item: CatalogItem, decision: ShareDecision): string {
	if (decision.action === "rename") {
		return applyRenameSuffix(item.name, decision.suffix ?? "");
	}
	return item.name;
}

function commitShareInnerTx(inner: ShareInner, decisions: ShareDecision[], onOverwrite?: ConnectionOverwrite): void {
	const items = catalogInner(inner);
	const itemKeys = new Set<string>();
	for (const item of items) {
		const key = decisionKey(item.kind, item.sourceId);
		if (itemKeys.has(key)) throw validationError("导入记录重复");
		itemKeys.add(key);
	}

	const decisionMap = new Map<string, ShareDecision>();
	for (const decision of decisions) {
		const key = decisionKey(decision.kind, decision.sourceId);
		if (decisionMap.has(key)) throw validationError("导入决策重复");
		decisionMap.set(key, decision);
	}
	if (decisionMap.size !== items.length) {
		throw validationError("导入决策不完整或与记录不匹配");
	}
	for (const item of items) {
		if (!decisionMap.has(decisionKey(item.kind, item.sourceId))) {
			throw validationError("导入决策不完整或与记录不匹配");
		}
	}

	const previewByKey = new Map(
		previewShareInner(inner).map((p) => [decisionKey(p.kind, p.sourceId), p])
	);
	const claimedNames: Record<ShareCategory, Set<string>> = {
		json: new Set(),
		sql: new Set(),
		redis: new Set(),
		cos: new Set(),
		mysql: new Set(),
	};
	const localNames: Record<ShareCategory, Set<string>> = {
		json: new Set(localNameMap("json").keys()),
		sql: new Set(localNameMap("sql").keys()),
		redis: new Set(localNameMap("redis").keys()),
		cos: new Set(localNameMap("cos").keys()),
		mysql: new Set(localNameMap("mysql").keys()),
	};

	const resolved: {item: CatalogItem; decision: ShareDecision; writeName: string}[] = [];
	for (const item of items) {
		const decision = decisionMap.get(decisionKey(item.kind, item.sourceId))!;
		const preview = previewByKey.get(decisionKey(item.kind, item.sourceId));
		const conflict = preview?.conflict ?? localNames[item.kind].has(item.name);
		if (!conflict) {
			if (decision.action !== "create") {
				throw validationError("无冲突项只能创建");
			}
		} else if (decision.action !== "skip" && decision.action !== "overwrite" && decision.action !== "rename") {
			throw validationError("冲突项只能跳过、覆盖或改名");
		}

		const writeName = writeNameFor(item, decision);
		if (decision.action === "create" || decision.action === "rename") {
			if (localNames[item.kind].has(writeName) || claimedNames[item.kind].has(writeName)) {
				throw validationError("改名后的名称已存在");
			}
			claimedNames[item.kind].add(writeName);
		}
		resolved.push({item, decision, writeName});
	}

	for (const {item, decision, writeName} of resolved) {
		applyItem(item, decision.action, writeName, onOverwrite);
	}
}

export function commitShareInner(inner: ShareInner, decisions: ShareDecision[], onOverwrite?: ConnectionOverwrite): void {
	requireVaultUnlocked();
	getVaultDb().transaction(() => {
		commitShareInnerTx(inner, decisions, onOverwrite);
	})();
}
