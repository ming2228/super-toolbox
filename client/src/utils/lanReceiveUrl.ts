export const LAN_UPLOAD_PATH = "/lan-upload";
export const LAN_UPLOAD_KEY_PARAM = "key";

export function buildLanUploadUrl(opts: {
	protocol: string;
	host: string;
	port?: string;
	key?: string;
}): string {
	const portPart = opts.port ? `:${opts.port}` : "";
	const url = `${opts.protocol}//${opts.host}${portPart}${LAN_UPLOAD_PATH}`;
	const key = opts.key?.trim();
	if (!key) return url;
	return `${url}?${LAN_UPLOAD_KEY_PARAM}=${encodeURIComponent(key)}`;
}

export function readLanUploadKey(search: string): string {
	const q = search.startsWith("?") ? search.slice(1) : search;
	return new URLSearchParams(q).get(LAN_UPLOAD_KEY_PARAM)?.trim() ?? "";
}

export function stripLanUploadKey(search: string): string {
	const q = search.startsWith("?") ? search.slice(1) : search;
	const params = new URLSearchParams(q);
	params.delete(LAN_UPLOAD_KEY_PARAM);
	const next = params.toString();
	return next ? `?${next}` : "";
}
