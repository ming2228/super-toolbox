export const MIGRATE_SQLITE_FILES = ["app-store.db"] as const;
export const EXCLUDED_SQLITE_FILES = ["media-meta.db", "reading-progress.db"] as const;
export const SHARE_CATEGORIES = ["json", "sql", "redis", "cos", "mysql"] as const;
export type ShareCategory = (typeof SHARE_CATEGORIES)[number];
export const SHARE_FORMAT = "node-tools-share";
export const SHARE_INNER_VERSION = 1;
export const SHARE_KEY_MIN_LEN = 6;

export type ShareEnvelope = {
	format: typeof SHARE_FORMAT;
	innerVersion: typeof SHARE_INNER_VERSION;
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
};
