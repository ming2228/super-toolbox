declare namespace RedisTool {
	type KeyType = "string" | "hash" | "list" | "set" | "zset";

	interface Connection {
		id: string;
		name: string;
		host: string;
		port: number;
		db: number;
		username: string;
		hasPassword: boolean;
		tls: boolean;
		keyDelimiter?: string;
		createdAt: string;
		updatedAt: string;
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
		encryptionConfigured: boolean;
		masterPasswordEnabled: boolean;
		unlocked: boolean;
		connections: Connection[];
		message: string;
	}

	interface ScanResult {
		cursor: string;
		keys: string[];
		hasMore: boolean;
	}

	type ScanTreeNode =
		| {type: "folder"; name: string}
		| {type: "leaf"; key: string};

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

	type KeyDetail =
		| { key: string; type: "string"; ttl: number; value: string; encoding: "utf8" | "binary" }
		| { key: string; type: "hash"; ttl: number; value: Record<string, string> }
		| { key: string; type: "list"; ttl: number; value: string[] }
		| { key: string; type: "set"; ttl: number; value: string[] }
		| { key: string; type: "zset"; ttl: number; value: { member: string; score: number }[] };
}
