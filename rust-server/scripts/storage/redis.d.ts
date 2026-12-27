// Redis commands are installed dynamically in redis.js. The Rust host owns the sockets.
interface RedisOptions {
	host: string;
	port: number;
	db: number;
	username?: string;
	password?: string;
	tls?: boolean;
}

interface Pipeline {
	type(key: string): number;
	ttl(key: string): number;
	call(command: string, ...args: (string | number)[]): number;
	exec(): Promise<[null, unknown][]>;
}

export function idleTimer(callback: () => void): () => void;
export function cancelIdle(callback: () => void): boolean;
export function releaseRedis(): void;

export default class Redis {
	constructor(options: RedisOptions);
	connect(): Promise<void>;
	disconnect(): void;
	pipeline(): Pipeline;
	ping(): Promise<string>;
	info(): Promise<string>;
	config(operation: "GET", name: string): Promise<string[]>;
	scan(cursor: string, match: "MATCH", pattern: string, count: "COUNT", limit: number): Promise<[string, string[]]>;
	scanForDelete(cursor: string, match: "MATCH", pattern: string, count: "COUNT", limit: number): Promise<[string, string[]]>;
	exists(...keys: string[]): Promise<number>;
	type(key: string): Promise<string>;
	ttl(key: string): Promise<number>;
	expire(key: string, seconds: number): Promise<number>;
	persist(key: string): Promise<number>;
	del(...keys: string[]): Promise<number>;
	unlink(...keys: string[]): Promise<number>;
	set(key: string, value: string, ...options: string[]): Promise<"OK" | null>;
	setHex(key: string, value: string, ...options: string[]): Promise<"OK" | null>;
	deleteListIndex(script: string, key: string, index: number, expected?: string): Promise<number>;
	getBuffer(key: string): Promise<{valid: boolean; toString(): string} | null>;
	hgetall(key: string): Promise<Record<string, string>>;
	hset(key: string, values: Record<string, string>): Promise<number>;
	hset(key: string, field: string, value: string): Promise<number>;
	hdel(key: string, ...fields: string[]): Promise<number>;
	lindex(key: string, index: number): Promise<string | null>;
	lpush(key: string, ...values: string[]): Promise<number>;
	rpush(key: string, ...values: string[]): Promise<number>;
	lrem(key: string, count: number, value: string): Promise<number>;
	lrange(key: string, start: number, stop: number): Promise<string[]>;
	sadd(key: string, ...members: string[]): Promise<number>;
	srem(key: string, ...members: string[]): Promise<number>;
	smembers(key: string): Promise<string[]>;
	zadd(key: string, score: number, member: string): Promise<number>;
	zrem(key: string, ...members: string[]): Promise<number>;
	zrange(key: string, start: number, stop: number, scores?: "WITHSCORES"): Promise<string[]>;
}
