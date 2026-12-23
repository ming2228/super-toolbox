export type RedisKeyspaceRow = {db: number; keys: number; expires: number};

export type RedisOverview = {
	version: string | null;
	role: string | null;
	uptimeSec: number | null;
	tcpPort: number | null;
	usedMemory: number | null;
	usedMemoryPeak: number | null;
	maxMemory: number | null;
	fragmentationRatio: number | null;
	connectedClients: number | null;
	opsPerSec: number | null;
	keyspaceHits: number | null;
	keyspaceMisses: number | null;
	databases: number | null;
	keyspace: RedisKeyspaceRow[];
};

const KEYSPACE_LINE = /^db(\d+):keys=(\d+),expires=(\d+)/;

function parseNumber(value: string): number | null {
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

function emptyOverview(databases: number | null): RedisOverview {
	return {
		version: null,
		role: null,
		uptimeSec: null,
		tcpPort: null,
		usedMemory: null,
		usedMemoryPeak: null,
		maxMemory: null,
		fragmentationRatio: null,
		connectedClients: null,
		opsPerSec: null,
		keyspaceHits: null,
		keyspaceMisses: null,
		databases,
		keyspace: []
	};
}

export function parseRedisOverview(info: string, databases: number | null): RedisOverview {
	const o = emptyOverview(databases);
	const keyspace: RedisKeyspaceRow[] = [];

	for (const rawLine of info.split("\n")) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;

		const keyspaceMatch = KEYSPACE_LINE.exec(line);
		if (keyspaceMatch) {
			keyspace.push({
				db: Number(keyspaceMatch[1]),
				keys: Number(keyspaceMatch[2]),
				expires: Number(keyspaceMatch[3])
			});
			continue;
		}

		const colon = line.indexOf(":");
		if (colon === -1) continue;
		const key = line.slice(0, colon);
		const value = line.slice(colon + 1);

		switch (key) {
			case "redis_version":
				o.version = value;
				break;
			case "role":
				o.role = value;
				break;
			case "uptime_in_seconds":
				o.uptimeSec = parseNumber(value);
				break;
			case "tcp_port":
				o.tcpPort = parseNumber(value);
				break;
			case "used_memory":
				o.usedMemory = parseNumber(value);
				break;
			case "used_memory_peak":
				o.usedMemoryPeak = parseNumber(value);
				break;
			case "maxmemory":
				o.maxMemory = parseNumber(value);
				break;
			case "mem_fragmentation_ratio":
				o.fragmentationRatio = parseNumber(value);
				break;
			case "connected_clients":
				o.connectedClients = parseNumber(value);
				break;
			case "instantaneous_ops_per_sec":
				o.opsPerSec = parseNumber(value);
				break;
			case "keyspace_hits":
				o.keyspaceHits = parseNumber(value);
				break;
			case "keyspace_misses":
				o.keyspaceMisses = parseNumber(value);
				break;
		}
	}

	o.keyspace = keyspace;
	return o;
}

export function parseDatabasesConfig(result: unknown): number | null {
	if (!Array.isArray(result) || result.length < 2) return null;
	if (result[0] !== "databases") return null;
	const n = Number(result[1]);
	if (!Number.isInteger(n) || n < 0) return null;
	return n;
}
