// Keep the original exports for callers that previously supported HTTPS only.
// Only accept an origin, never silently broaden a repository URL to a whole service.
export function httpsOrigin(value: string) {
	const match = /^(https?):\/\/([a-z0-9][a-z0-9.-]*)(?::(\d{1,5}))?\/?$/i.exec(value.trim());
	if (!match) return "";
	const scheme = match[1].toLowerCase();
	const host = match[2].toLowerCase();
	const labels = host.split(".");
	if (host.length > 253 || labels.some(part => !part || part.length > 63 || /^-|-$/.test(part))) return "";
	// Avoid differing interpretations of shorthand, octal and hexadecimal IPv4 in URL parsers.
	if (/^(?:\d+|0x[\da-f]*)$/.test(labels[labels.length - 1]) &&
		(labels.length !== 4 || labels.some(part => !/^(?:0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255))) return "";
	const standard = scheme === "https" ? 443 : 80;
	const port = Number(match[3] ?? standard);
	if (!port || port > 65535) return "";
	return scheme + "://" + host + (port === standard ? "" : ":" + port);
}

export function matchesHttpsRepository(url: string, origin: string) {
	if (!origin || url.length > 2048) return false;
	const match = /^(https?:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?)\/([\w./~+-]+)$/.exec(url);
	return !!match && httpsOrigin(match[1]) === origin && match[2].split("/").some(part => part && part !== "." && part !== "..");
}
