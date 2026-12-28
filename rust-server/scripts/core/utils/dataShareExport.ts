import {exportHttpBackup} from "./httpClientBackup.js";
import {listCosAccounts, getCosAccountSecrets} from "./cosAccountStore.js";
import {SHARE_CATEGORIES, type ShareCategory, type ShareInner} from "./dataShareTypes.js";
import {listJsonEditFiles, getJsonEditFile} from "./jsonEditStore.js";
import {listMysqlConns, getDatabaseCredentials} from "./mysqlConnStore.js";
import {listRedisAccounts, getRedisAccountForConnect} from "./redisAccountStore.js";
import {listProjects, getProject, getConnectionSecrets} from "./sqlProjectStore.js";
import {listTree, getSnippet} from "./sqlTreeStore.js";
import {requireVaultUnlocked} from "./vaultService.js";

const SHARE_CATEGORY_SET = new Set<string>(SHARE_CATEGORIES);

function validationError(message: string): Error {
	return Object.assign(new Error(message), {statusCode: 400});
}

function assertCategories(categories: ShareCategory[]): void {
	if (!categories.length) {
		throw validationError("请至少选择一个类别");
	}
	for (const id of categories) {
		if (!SHARE_CATEGORY_SET.has(id)) {
			throw validationError("非法类别");
		}
	}
}

function exportJsonEdit(): ShareInner["jsonEdit"] {
	const files = listJsonEditFiles();
	if (files.some(file => file.large)) {
		throw validationError("JSON 编辑器包含分块文件，无法打包分享。请单独导出文件，或取消勾选 JSON 编辑器。");
	}
	return files.map((meta) => {
		const file = getJsonEditFile(meta.id);
		return {id: file.id, name: file.name, jsonText: file.jsonText};
	});
}

function exportSqlProjects(): ShareInner["sqlProjects"] {
	return listProjects().map((project) => {
		const detail = getProject(project.id);
		const tree = listTree(project.id);
		const secrets =
			detail.source === "connection"
				? getConnectionSecrets(project.id)
				: {username: "", password: ""};
		return {
			id: detail.id,
			name: detail.name,
			dialect: detail.dialect,
			source: detail.source,
			schemaJson: JSON.stringify(detail.schema),
			host: detail.host,
			port: detail.port,
			dbName: detail.dbName,
			sqlitePath: detail.sqlitePath,
			username: secrets.username,
			password: secrets.password,
			folders: tree.folders.map((folder) => ({
				id: folder.id,
				parentId: folder.parentId,
				name: folder.name,
				sortOrder: folder.sortOrder,
			})),
			snippets: tree.snippets.map((meta) => {
				const snippet = getSnippet(meta.id);
				return {
					id: snippet.id,
					folderId: snippet.folderId,
					name: snippet.name,
					content: snippet.content,
					sortOrder: snippet.sortOrder,
				};
			}),
		};
	});
}

function exportRedis(): ShareInner["redis"] {
	return listRedisAccounts().map((account) => {
		const conn = getRedisAccountForConnect(account.id);
		return {
			id: conn.id,
			name: conn.name,
			host: conn.host,
			port: conn.port,
			db: conn.db,
			tls: conn.tls,
			...(conn.keyDelimiter ? {keyDelimiter: conn.keyDelimiter} : {}),
			username: conn.username,
			password: conn.password,
		};
	});
}

function exportCos(): ShareInner["cos"] {
	return listCosAccounts().map((account) => {
		const secrets = getCosAccountSecrets(account.id);
		return {
			id: account.id,
			name: account.name,
			secretId: secrets.secretId,
			secretKey: secrets.secretKey,
			customDomain: JSON.stringify(secrets.customDomain),
		};
	});
}

function exportMysql(): ShareInner["mysql"] {
	return listMysqlConns().map((conn) => {
		const secrets = getDatabaseCredentials(conn.id);
		return {
			id: conn.id,
			name: conn.name,
			host: secrets.host,
			port: secrets.port,
			user: secrets.user,
			password: secrets.password,
			// 明确写入空配置，覆盖时可清除旧连接的隧道和设置。
			transport: secrets.transport ?? {},
			settings: secrets.settings ?? {},
			...(secrets.transport?.ssh ? {sshSecret: secrets.sshSecret} : {}),
		};
	});
}

export function buildShareInner(categories: ShareCategory[]): ShareInner {
	requireVaultUnlocked();
	assertCategories(categories);
	const selected = new Set<string>(categories);
	const http = selected.has("http") ? exportHttpBackup() : undefined;
	if (selected.has("http") && selected.size === 1 && !http) throw validationError("HTTP 客户端暂无可导出的数据");
	return {
		exportedAt: new Date().toISOString(),
		categories: http ? categories : categories.filter(c => c !== "http"),
		...(http ? {http} : {}),
		jsonEdit: selected.has("json") ? exportJsonEdit() : [],
		sqlProjects: selected.has("sql") ? exportSqlProjects() : [],
		redis: selected.has("redis") ? exportRedis() : [],
		cos: selected.has("cos") ? exportCos() : [],
		mysql: selected.has("mysql") ? exportMysql() : [],
	};
}
