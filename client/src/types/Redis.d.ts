declare namespace RedisTool {
	type KeyType = "string" | "hash" | "list" | "set" | "zset";

	interface Connection {
		id: string;
		name: string;
		host: string;
		port: number;
		db: number;
		tls: boolean;
		keyDelimiter?: string;
		updateAt: number;
	}

	interface ConnectionInput {
		name: string;
		host: string;
		port: number;
		db?: number;
		username?: string;
		password?: string;
		tls?: boolean;
		keyDelimiter?: string;
	}

	interface ConfigStatus {
		connections: Connection[];
	}

	interface ScanResult {
		cursor: string;
		keys: string[];
		hasMore: boolean;
	}

	type ScanTreeNode =
		| {type: "folder"; name: string}
		| {type: "leaf"; key: string; keyType: string; ttl: number};

	interface ScanTreeResult {
		nodes: ScanTreeNode[];
		cursor: string;
		hasMore: boolean;
	}

	interface KeyTtlInfo {
		key: string;
		exists: boolean;
		ttl: number;
	}

	interface KeyspaceRow {
		db: number;
		keys: number;
		expires: number;
	}

	interface Overview {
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
		keyspaceAvailable?: boolean;
		databases: number | null;
		keyspace: KeyspaceRow[];
	}

	type KeyDetail =
		| { key: string; type: "string"; ttl: number; value: string; encoding: "utf8" | "binary" }
		| { key: string; type: "hash"; ttl: number; value: Record<string, string> }
		| { key: string; type: "list"; ttl: number; value: string[] }
		| { key: string; type: "set"; ttl: number; value: string[] }
		| { key: string; type: "zset"; ttl: number; value: { member: string; score: number }[] };

	interface RedisBatchWrite {
		key: string;
		type: KeyType;
		value: unknown;
		ttl?: number;
	}

	interface RedisBatchRequest {
		targets: {connectionId: string; db: number}[];
		deletes: string[];
		writes: RedisBatchWrite[];
	}

	interface RedisBatchMismatch {
		connectionId: string;
		db: number;
		key: string;
		expectedType: KeyType;
		actualType: string;
	}

	interface RedisBatchTargetResult {
		connectionId: string;
		db: number;
		deleted: string[];
		written: string[];
		errors: {key: string; message: string}[];
	}

	interface RedisBatchResponse {
		results: RedisBatchTargetResult[];
		mismatches: RedisBatchMismatch[];
	}

	interface RedisBatchForceItem {
		connectionId: string;
		db: number;
		write: RedisBatchWrite;
	}

	interface RedisBatchForceResult {
		results: {connectionId: string; db: number; key: string; ok: boolean; message?: string}[];
	}
}
