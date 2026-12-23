import type {getDatabaseCredentials} from "./mysqlConnStore.js";
import type {getRedisAccountForConnect} from "./redisAccountStore.js";
import type {getCosAccountSecrets} from "./cosAccountStore.js";

type Credentials = {
	mysql: ReturnType<typeof getDatabaseCredentials>;
	redis: ReturnType<typeof getRedisAccountForConnect>;
	cos: ReturnType<typeof getCosAccountSecrets>;
};
type Share = {
	kind: keyof Credentials;
	id: string;
	resource: {name: string; credentials?: Credentials[keyof Credentials]};
};

// Only the serialized Rust storage VM installs this context. Never populate
// it from route bodies or a concurrent Node HTTP handler.
let shares: Share[] = [];
export function setConnectionShares(value: Share[] = []): void {
	shares = value;
}

export function sharedCredentials<K extends keyof Credentials>(kind: K, id: string): Credentials[K] | undefined {
	if (!id.startsWith("share-")) return;
	const credentials = shares.find(s => s.kind === kind && s.id === id)?.resource.credentials;
	if (!credentials) throw Object.assign(new Error("共享连接不可用"), {statusCode: 403});
	return {...credentials, ...(kind === "redis" ? {id} : {})} as Credentials[K];
}

export function sharedMysqlNames(): string {
	return JSON.stringify(shares.filter(s => s.kind === "mysql").map(s => [s.id, s.resource.name]));
}
