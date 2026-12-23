// Require an origin, so entering a repository path cannot silently broaden the credential scope.
export function httpsOrigin(value: string) {
	const input = value.trim();
	const match = /^https:\/\/([a-z0-9][a-z0-9.-]*)(?::(\d{1,5}))?\/?$/i.exec(input);
	if (!match || match[1].length > 253 || match[1].split(".").some(part => !part || part.length > 63 || /^-|-$/.test(part))) return "";
	const port = Number(match[2] ?? 443);
	if (!port || port > 65535) return "";
	return "https://" + match[1].toLowerCase() + (port === 443 ? "" : ":" + port);
}

export function matchesHttpsRepository(url: string, origin: string) {
	if (!origin || url.length > 2048) return false;
	const match = /^(https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(?::\d{1,5})?)\/([\w./~+-]+)$/.exec(url);
	return !!match && httpsOrigin(match[1]) === origin && match[2].split("/").some(part => part && part !== "." && part !== "..");
}
