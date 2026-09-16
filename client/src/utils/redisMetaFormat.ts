export function formatRedisTtl(ttl: number): string {
	if (ttl <= -2) return "过期";
	if (ttl === -1) return "永久";
	if (ttl < 60) return `${ttl}s`;
	if (ttl < 3600) return `${Math.floor(ttl / 60)}m`;
	if (ttl < 86400) return `${Math.floor(ttl / 3600)}h`;
	return `${Math.floor(ttl / 86400)}d`;
}

export function formatMemoryBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

export function chunkKeys(keys: string[], size: number): string[][] {
	if (size < 1) throw new Error("chunk size must be >= 1");
	const chunks: string[][] = [];
	for (let i = 0; i < keys.length; i += size) {
		chunks.push(keys.slice(i, i + size));
	}
	return chunks;
}
