export function buildLanShareUrl(
	location: {protocol: string; port: string},
	host: string,
	sharePath: string
): string {
	const portPart = location.port ? `:${location.port}` : "";
	return `${location.protocol}//${host}${portPart}${sharePath}`;
}

export function selectLanShareHost(addresses: string[], hostname: string, selectedHost = ""): string {
	if (addresses.includes(selectedHost)) return selectedHost;
	if (addresses.includes(hostname)) return hostname;
	return addresses[0] || "";
}
