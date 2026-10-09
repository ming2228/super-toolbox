export type SiteHeaders = Record<string, string | null>;
export type SiteFile = {path: string; size: number; headers?: SiteHeaders};
export type StaticSitePlan = {
	connectionId: string;
	Bucket: string;
	Region: string;
	Prefix: string;
	headers: SiteHeaders;
	cleanup: boolean;
	files: SiteFile[];
};
export type StaticSiteResult = {
	uploadSuccess: boolean;
	files: Array<{path: string; key: string; status: "success" | "error" | "skipped"; message?: string}>;
	deletedCount: number;
	cleanupErrors: Array<{key: string; message: string}>;
	cleanupSkipped: boolean;
};

export const SITE_HEADER_NAMES = ["Content-Type", "Cache-Control", "Content-Disposition", "Content-Encoding", "Expires", "x-cos-meta-*"];
export const DEFAULT_SITE_HEADERS: SiteHeaders = {"Cache-Control": "no-cache", "Content-Disposition": "inline"};

function invalid(message: string): never {
	throw Object.assign(new Error(message), {statusCode: 400});
}

export function normalizeSiteHeaders(input: unknown): SiteHeaders {
	if (input === undefined) return {};
	if (!input || typeof input !== "object" || Array.isArray(input)) invalid("Headers 必须是参数和值的对象");
	const result: SiteHeaders = {};
	for (const [name, value] of Object.entries(input)) {
		const canonical = SITE_HEADER_NAMES.slice(0, 5).find(n => n.toLowerCase() === name.toLowerCase())
			|| (/^x-cos-meta-[a-z0-9-]+$/i.test(name) ? name.toLowerCase() : "");
		if (!canonical) invalid(`不支持的 Header：${name}`);
		if (canonical in result) invalid(`重复的 Header：${name}`);
		if (value !== null && (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value))) invalid(`Header 值无效：${name}`);
		result[canonical] = value === null ? null : (value as string).trim();
	}
	return result;
}

export function resolveStaticSiteHeaders(global: SiteHeaders, overrides: SiteHeaders = {}): Record<string, string> {
	const merged = {...normalizeSiteHeaders(global), ...normalizeSiteHeaders(overrides)};
	return Object.fromEntries(Object.entries(merged).filter((entry): entry is [string, string] => entry[1] !== null));
}

export function validateSitePath(input: unknown): string {
	if (typeof input !== "string" || !input || /[\\\x00-\x1f\x7f]/.test(input)) invalid("文件相对路径无效");
	if (input.split("/").some(part => !part || part === "." || part === "..")) invalid(`文件路径不能越出上传目录：${input}`);
	return input;
}

export function normalizeSitePrefix(input: unknown): string {
	if (typeof input !== "string") invalid("上传目录无效");
	const prefix = input.replace(/^\/+|\/+$/g, "");
	return prefix ? validateSitePath(prefix) + "/" : "";
}

export function normalizeStaticSitePlan(input: unknown): StaticSitePlan {
	if (!input || typeof input !== "object" || Array.isArray(input)) invalid("上传参数无效");
	const value = input as Record<string, unknown>;
	for (const name of ["connectionId", "Bucket", "Region"]) {
		if (typeof value[name] !== "string" || !(value[name] as string).trim()) invalid(`${name} 不能为空`);
	}
	const Prefix = normalizeSitePrefix(value.Prefix);
	if (!Array.isArray(value.files) || !value.files.length || value.files.length > 10000) invalid("请选择 1 至 10000 个网站文件");
	const seen = new Set<string>();
	const files = value.files.map((file: unknown): SiteFile => {
		if (!file || typeof file !== "object") invalid("文件信息无效");
		const f = file as Record<string, unknown>;
		const path = validateSitePath(f.path);
		if (new TextEncoder().encode(Prefix + path).length > 1024) invalid(`对象路径过长：${path}`);
		if (seen.has(path)) invalid(`重复的文件路径：${path}`);
		seen.add(path);
		if (!Number.isSafeInteger(f.size) || (f.size as number) < 0) invalid(`文件大小无效：${path}`);
		return {path, size: f.size as number, headers: normalizeSiteHeaders(f.headers)};
	});
	if (value.cleanup !== undefined && typeof value.cleanup !== "boolean") invalid("清理选项无效");
	return {
		connectionId: value.connectionId as string, Bucket: value.Bucket as string, Region: value.Region as string,
		Prefix, files, headers: normalizeSiteHeaders(value.headers), cleanup: value.cleanup === true
	};
}
