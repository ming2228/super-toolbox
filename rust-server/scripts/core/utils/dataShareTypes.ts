import type {HttpClientBackup} from "./httpClientBackup.js";
import type {MysqlConnInput} from "./mysqlConnStore.js";

export const MIGRATE_SQLITE_FILES = ["app-store.db"] as const;
export const EXCLUDED_SQLITE_FILES = ["media-meta.db", "reading-progress.db"] as const;
export const SHARE_CATEGORIES = ["json", "sql", "redis", "cos", "mysql", "http"] as const;
export type ShareCategory = (typeof SHARE_CATEGORIES)[number];
export const SHARE_FORMAT = "super-toolbox-share";
export const SHARE_INNER_VERSION = 1;
export const SHARE_KEY_MIN_LEN = 6;

export type ShareEnvelope = {
	format: typeof SHARE_FORMAT;
	innerVersion: typeof SHARE_INNER_VERSION | 2;
	ciphertext: string;
};

export type ShareAction = "create" | "skip" | "overwrite" | "rename";

export type ShareDecision = {
	kind: ShareCategory;
	sourceId: string;
	action: ShareAction;
	suffix?: string;
};

export type SharePreviewItem = {
	kind: ShareCategory;
	sourceId: string;
	name: string;
	conflict: boolean;
	summary?: string;
};

export type ShareInner = {
	exportedAt: string;
	http?: HttpClientBackup;
	categories: ShareCategory[];
	jsonEdit: {id: string; name: string; jsonText: string}[];
	sqlProjects: {
		id: string;
		name: string;
		dialect: string;
		source: string;
		schemaJson: string;
		host: string | null;
		port: number | null;
		dbName: string | null;
		sqlitePath: string | null;
		username: string;
		password: string;
		folders: {id: string; parentId: string | null; name: string; sortOrder: number}[];
		snippets: {id: string; folderId: string | null; name: string; content: string; sortOrder: number}[];
	}[];
	redis: {
		id: string;
		name: string;
		host: string;
		port: number;
		db: number;
		tls: boolean;
		keyDelimiter?: string;
		username: string;
		password: string;
	}[];
	cos: {id: string; name: string; secretId: string; secretKey: string; customDomain: string}[];
	mysql: (MysqlConnInput & {id: string})[];
};
