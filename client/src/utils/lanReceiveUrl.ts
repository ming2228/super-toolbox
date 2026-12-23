export const LAN_UPLOAD_PATH = "/lan-upload";

export function buildLanUploadUrl(opts: {
	protocol: string;
	host: string;
	port?: string;
	ticket?: string;
}): string {
	const portPart = opts.port ? `:${opts.port}` : "";
	const url = `${opts.protocol}//${opts.host}${portPart}${LAN_UPLOAD_PATH}`;
	// Fragments stay out of the initial HTTP request and its access logs.
	return opts.ticket ? `${url}#ticket=${encodeURIComponent(opts.ticket)}` : url;
}

export function readLanUploadTicket(hash: string): string {
	return new URLSearchParams(hash.replace(/^#/, "")).get("ticket") ?? "";
}
