import Redis, {idleTimer, cancelIdle} from "../../storage/redis.js";
import {deleteTask} from "./redisDeleteTask.js";
import {getRedisAccountForConnect} from "./redisAccountStore.js";
import {getBaseRedisConnectionId, parseRedisConnectionScope} from "./redisConnectionScope.js";
import {parseDatabasesConfig, parseRedisOverview, type RedisOverview} from "./redisInfoParse.js";

interface PooledClient {
	client: Redis;
	timer: () => void;
}

const pool = new Map<string, PooledClient>();

function poolKey(connectionId: string) {
	return connectionId;
}

export type RedisKeyType = "string" | "hash" | "list" | "set" | "zset";

export interface ScanResult {
	cursor: string;
	keys: string[];
	hasMore: boolean;
}

export interface KeyDetailBase {
	key: string;
	type: RedisKeyType;
	ttl: number;
}

export type KeyDetail =
	| (KeyDetailBase & {type: "string"; value: string; encoding: "utf8" | "binary"})
	| (KeyDetailBase & {type: "hash"; value: Record<string, string>})
	| (KeyDetailBase & {type: "list"; value: string[]})
	| (KeyDetailBase & {type: "set"; value: string[]})
	| (KeyDetailBase & {type: "zset"; value: {member: string; score: number}[]});

function scheduleIdleDisconnect(connectionId: string, entry: PooledClient) {
	cancelIdle(entry.timer);
	entry.timer = idleTimer(() => {
		entry.client.disconnect();
		pool.delete(connectionId);
	});
}

export function evictConnection(connectionId: string) {
	const prefix = `${connectionId}::db:`;
	for (const [key, entry] of pool) {
		if (key !== connectionId && !key.startsWith(prefix)) continue;
		cancelIdle(entry.timer);
		entry.client.disconnect();
		pool.delete(key);
	}
}

function buildRedisOptions(cfg: {
	host: string;
	port: number;
	db: number;
	username: string;
	password: string;
	tls: boolean;
}) {
	return {
		host: cfg.host,
		port: cfg.port,
		db: cfg.db,
		username: cfg.username || undefined,
		password: cfg.password || undefined,
		tls: cfg.tls
	};
}

async function getClient(connectionId: string): Promise<Redis> {
	const key = poolKey(connectionId);
	const existing = pool.get(key);
	if (existing) {
		scheduleIdleDisconnect(key, existing);
		return existing.client;
	}
	const {connectionId: id, db} = parseRedisConnectionScope(connectionId);
	const cfg = getRedisAccountForConnect(id);
	const client = new Redis(buildRedisOptions({...cfg, db: db ?? cfg.db}));
	await client.connect();
	await client.ping();
	const entry: PooledClient = {client, timer: idleTimer(() => {})};
	pool.set(key, entry);
	scheduleIdleDisconnect(key, entry);
	return client;
}

export async function readRedisOverview(
	client: {info: () => Promise<string>; config: (op: "GET", key: string) => Promise<unknown>}
): Promise<RedisOverview> {
	const info = await client.info();
	let databases: number | null = null;
	try {
		databases = parseDatabasesConfig(await client.config("GET", "databases"));
	} catch {
		databases = null;
	}
	return parseRedisOverview(info, databases);
}

export async function getOverview(connectionId: string): Promise<RedisOverview> {
	return readRedisOverview(await getClient(getBaseRedisConnectionId(connectionId)));
}

export async function testConnection(connectionId: string) {
	const client = await getClient(connectionId);
	return client.ping();
}

export async function testEphemeralConnection(input: {
	host: string;
	port: number;
	db?: number;
	username?: string;
	password?: string;
	tls?: boolean;
}) {
	const client = new Redis(buildRedisOptions({
		host: input.host,
		port: input.port,
		db: input.db ?? 0,
		username: input.username || "",
		password: input.password || "",
		tls: Boolean(input.tls)
	}));
	try {
		await client.connect();
		return await client.ping();
	} finally {
		client.disconnect();
	}
}

export {normalizeScanPattern} from "./redisPattern.js";
import {normalizeScanPattern} from "./redisPattern.js";
import {assertMemoryKeysLimit, foldMemoryUsagePipeline} from "./redisKeyMeta.js";

export async function scanKeys(connectionId: string, pattern = "*", cursor = "0", count = 50): Promise<ScanResult> {
	const client = await getClient(connectionId);
	const matchPattern = normalizeScanPattern(pattern);
	const matched: string[] = [];
	let nextCursor = String(cursor);
	const maxLoops = 500;

	for (let i = 0; i < maxLoops && matched.length < count; i++) {
		const [c, batch] = await client.scan(nextCursor, "MATCH", matchPattern, "COUNT", Math.max(count, 100));
		nextCursor = String(c);
		for (const key of batch) {
			matched.push(key);
			if (matched.length >= count) break;
		}
		if (nextCursor === "0") break;
	}

	return {
		cursor: nextCursor,
		keys: matched,
		hasMore: nextCursor !== "0"
	};
}

export async function scanKeyPage(connectionId: string, pattern: string, cursor: string, count: number): Promise<ScanResult> {
	const client = await getClient(connectionId);
	// Preserve the entire SCAN reply. Redis may return more keys than its COUNT hint.
	const [next, keys] = await client.scan(cursor, "MATCH", normalizeScanPattern(pattern), "COUNT", count);
	return {cursor: next, keys, hasMore: next !== "0"};
}

export async function getKeyDetail(connectionId: string, key: string): Promise<KeyDetail> {
	const client = await getClient(connectionId);
	const [type, ttl] = await Promise.all([client.type(key), client.ttl(key)]);
	if (type === "none") throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
	const base = {key, ttl, type: type as RedisKeyType};
	switch (type) {
		case "string": {
			const buf = await client.getBuffer(key);
			if (!buf) return {...base, type: "string", value: "", encoding: "utf8"};
			// Rust has already decoded UTF-8 or encoded binary data as hex.
			return {
				...base,
				type: "string",
				value: buf.toString(),
				encoding: buf.valid ? "utf8" : "binary"
			};
		}
		case "hash": {
			const value = await client.hgetall(key);
			return {...base, type: "hash", value};
		}
		case "list": {
			const value = await client.lrange(key, 0, -1);
			return {...base, type: "list", value};
		}
		case "set": {
			const value = await client.smembers(key);
			return {...base, type: "set", value};
		}
		case "zset": {
			const raw = await client.zrange(key, 0, -1, "WITHSCORES");
			const value: {member: string; score: number}[] = [];
			for (let i = 0; i < raw.length; i += 2) {
				value.push({member: raw[i], score: Number(raw[i + 1])});
			}
			return {...base, type: "zset", value};
		}
		default:
			throw new Error(`不支持的数据类型: ${type}`);
	}
}

async function applyTtl(client: Redis, key: string, ttl?: number) {
	if (ttl === undefined) return;
	const ttlSec = Math.floor(Number(ttl));
	if (!Number.isFinite(ttlSec)) {
		throw Object.assign(new Error("TTL 无效"), {statusCode: 400});
	}
	if (ttlSec > 0) await client.expire(key, Math.min(ttlSec, 2147483647));
	else await client.persist(key);
}

export async function getKeyTtl(connectionId: string, key: string) {
	if (!key?.trim()) throw Object.assign(new Error("缺少 key"), {statusCode: 400});
	const client = await getClient(connectionId);
	const exists = await client.exists(key);
	if (!exists) return {key, exists: false, ttl: -2};
	const ttl = await client.ttl(key);
	return {key, exists: true, ttl};
}

/** 仅更新 TTL，不触碰 key 的值 */
export async function updateKeyTtl(connectionId: string, key: string, ttl: number) {
	if (!key?.trim()) throw Object.assign(new Error("缺少 key"), {statusCode: 400});
	const client = await getClient(connectionId);
	const n = await client.exists(key);
	if (!n) throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
	await applyTtl(client, key, ttl);
}

function isTtlOnlyUpdate(body: {value?: unknown; ttl?: number}) {
	return body.ttl !== undefined && (body.value === undefined || body.value === null);
}

type StringWrite = {
	key: string;
	value?: unknown;
	ttl?: number;
	encoding?: "utf8" | "binary";
};

export async function writeString(client: Pick<Redis, "set" | "setHex">, body: StringWrite, create: boolean) {
	const options = [create ? "NX" : "XX"];
	if (body.ttl !== undefined) {
		const seconds = Math.floor(Number(body.ttl));
		if (!Number.isFinite(seconds)) throw Object.assign(new Error("TTL 无效"), {statusCode: 400});
		if (seconds > 0) options.push("EX", String(Math.min(seconds, 2147483647)));
	} else if (!create) {
		options.push("KEEPTTL");
	}
	const value = String(body.value ?? "");
	const result = body.encoding === "binary"
		? await client.setHex(body.key, value, ...options)
		: await client.set(body.key, value, ...options);
	if (result === null) {
		if (create) throw new Error("Key 已存在");
		throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
	}
}

export async function createKey(connectionId: string, body: {
	encoding?: "utf8" | "binary";
	key: string;
	type: RedisKeyType;
	value?: unknown;
	ttl?: number;
}) {
	const client = await getClient(connectionId);
	const {key, type} = body;
	if (await client.exists(key)) throw new Error("Key 已存在");
	switch (type) {
		case "string":
			return writeString(client, body, true);
		case "hash": {
			const obj = (body.value || {}) as Record<string, string>;
			if (Object.keys(obj).length) await client.hset(key, obj);
			else await client.hset(key, "_placeholder", "");
			break;
		}
		case "list": {
			const arr = (body.value || []) as string[];
			if (arr.length) await client.rpush(key, ...arr);
			else await client.rpush(key, "");
			break;
		}
		case "set": {
			const arr = (body.value || []) as string[];
			if (arr.length) await client.sadd(key, ...arr);
			else await client.sadd(key, "_placeholder");
			break;
		}
		case "zset": {
			const arr = (body.value || []) as {member: string; score: number}[];
			for (const item of arr) await client.zadd(key, item.score, item.member);
			if (!arr.length) await client.zadd(key, 0, "_placeholder");
			break;
		}
	}
	await applyTtl(client, key, body.ttl);
}

export async function updateKey(connectionId: string, body: {
	encoding?: "utf8" | "binary";
	key: string;
	value?: unknown;
	ttl?: number;
}) {
	const client = await getClient(connectionId);
	if (isTtlOnlyUpdate(body)) {
		if (!await client.exists(body.key)) throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
		await applyTtl(client, body.key, body.ttl);
		return;
	}
	const type = await client.type(body.key);
	if (type === "none") throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
	if (body.encoding !== undefined && type !== "string") throw new Error("Key 类型已变更，请刷新后重试");
	switch (type) {
		case "string":
			return writeString(client, body, false);
		case "hash": {
			await client.del(body.key);
			const obj = (body.value || {}) as Record<string, string>;
			if (Object.keys(obj).length) await client.hset(body.key, obj);
			break;
		}
		case "list": {
			const arr = (body.value || []) as string[];
			await client.del(body.key);
			if (arr.length) await client.rpush(body.key, ...arr);
			break;
		}
		case "set": {
			const arr = (body.value || []) as string[];
			await client.del(body.key);
			if (arr.length) await client.sadd(body.key, ...arr);
			break;
		}
		case "zset": {
			const arr = (body.value || []) as {member: string; score: number}[];
			await client.del(body.key);
			for (const item of arr) await client.zadd(body.key, item.score, item.member);
			break;
		}
		default:
			throw new Error("不支持的数据类型: " + type);
	}
	if (body.ttl !== undefined) await applyTtl(client, body.key, body.ttl);
}

export async function deleteKey(connectionId: string, key: string) {
	const client = await getClient(connectionId);
	const n = await client.del(key);
	if (!n) throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
}

export interface DeleteFolderKeysRequest {
	prefixPath: string[];
	filterPattern?: string;
}

export interface DeleteFolderKeysResult {
	deleted: number;
}

export function runDeleteTask(scope:string, input:Parameters<typeof deleteTask>[1], owner?:string) {
	return deleteTask(scope,input,getClient,owner);
}

export async function deleteKeysByFolderPrefix(
	connectionId: string,
	body: DeleteFolderKeysRequest
): Promise<DeleteFolderKeysResult> {
	let job = await runDeleteTask(connectionId, {action:"start",filterPattern:body.filterPattern,
		folders:[{path:body.prefixPath,selected:true}]});
	while (!job.done) job = await runDeleteTask(connectionId,{action:"step",taskId:job.taskId});
	if (job.error) throw new Error(job.error);
	return {deleted:job.deleted};
}

async function assertKeyType(client: Redis, key: string, expected: RedisKeyType) {
	const type = await client.type(key);
	if (type === "none") throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
	if (type !== expected) throw new Error(`Key 类型不是 ${expected}`);
}

export async function upsertHashField(connectionId: string, key: string, field: string, value: string) {
	const client = await getClient(connectionId);
	await assertKeyType(client, key, "hash");
	await client.hset(key, field, value);
}

export async function deleteHashField(connectionId: string, key: string, field: string) {
	const client = await getClient(connectionId);
	await assertKeyType(client, key, "hash");
	await client.hdel(key, field);
}

export async function pushListItem(connectionId: string, key: string, value: string, position: "left" | "right" = "right") {
	const client = await getClient(connectionId);
	await assertKeyType(client, key, "list");
	if (position === "left") await client.lpush(key, value);
	else await client.rpush(key, value);
}

// LREM alone would remove the first duplicate. Verify the selected row and
// reserve a marker before modifying anything, then restore it if LREM fails.
export const DELETE_LIST_INDEX = `
local key, index = KEYS[1], tonumber(ARGV[1])
local item = redis.call("LRANGE", key, index, index)[1]
if not item or (ARGV[2] and ARGV[2] ~= item) then return 0 end
-- A directional LREM suffices unless this value occurs on both sides.
-- Prefer LPOS, then use the same LRANGE permission as the list viewer
-- when LPOS is unavailable. Bound each Lua allocation.
local function contains(value, start, stop)
    if stop and stop < start then return false end
    local pos = redis.pcall("LPOS", key, value, "RANK", stop and 1 or -1)
    if type(pos) ~= "table" then return pos and pos >= start and (not stop or pos <= stop) end
    while not stop or start <= stop do
        local last = stop and math.min(start + 255, stop) or start + 255
        local rows = redis.call("LRANGE", key, start, last)
        for _, v in ipairs(rows) do
            if v == value then return true end
        end
        if #rows < 256 then break end
        start = last + 1
    end
    return false
end
if not contains(item, 0, index - 1) then return redis.call("LREM", key, 1, item) end
if not contains(item, index + 1) then return redis.call("LREM", key, -1, item) end
local marker = "\\0super-toolbox:" .. redis.sha1hex(key .. ARGV[1])
if contains(marker, 0, index - 1) then return 0 end
redis.call("LSET", key, index, marker)
local result = redis.pcall("LREM", key, 1, marker)
if result ~= 1 then redis.call("LSET", key, index, item) end
return result
`;

export async function removeListItem(client: Pick<Redis, "deleteListIndex" | "lrem">, key: string, opts: {value?: string; index?: number}) {
	if (opts.index === undefined && typeof opts.value === "string") {
		await client.lrem(key, 1, opts.value);
		return;
	}
	if (opts.index === undefined || !Number.isSafeInteger(opts.index) || opts.index < 0) {
		throw Object.assign(new Error("无效的列表索引"), {statusCode: 400});
	}
	if (await client.deleteListIndex(DELETE_LIST_INDEX, key, opts.index, opts.value) !== 1) {
		throw Object.assign(new Error("列表已变更，请刷新后重试"), {statusCode: 409});
	}
}

export async function deleteListItem(connectionId: string, key: string, opts: {value?: string; index?: number}) {
	const client = await getClient(connectionId);
	await assertKeyType(client, key, "list");
	await removeListItem(client, key, opts);
}

export async function addSetMember(connectionId: string, key: string, member: string) {
	const client = await getClient(connectionId);
	await assertKeyType(client, key, "set");
	await client.sadd(key, member);
}

export async function deleteSetMember(connectionId: string, key: string, member: string) {
	const client = await getClient(connectionId);
	await assertKeyType(client, key, "set");
	await client.srem(key, member);
}

export async function upsertZSetMember(connectionId: string, key: string, member: string, score: number) {
	const client = await getClient(connectionId);
	await assertKeyType(client, key, "zset");
	await client.zadd(key, score, member);
}

export async function deleteZSetMember(connectionId: string, key: string, member: string) {
	const client = await getClient(connectionId);
	await assertKeyType(client, key, "zset");
	await client.zrem(key, member);
}

export type {ScanTreeRequest, ScanTreeResponse} from "./redisKeyTreeScan.js";
import {
	scanKeyTree as scanKeyTreeImpl,
	type ScanTreeRequest,
	type ScanTreeResponse
} from "./redisKeyTreeScan.js";

export function scanKeyTree(connectionId: string, body: ScanTreeRequest): Promise<ScanTreeResponse> {
	return scanKeyTreeImpl(getClient, connectionId, body);
}

export interface KeysMemoryItem {
	key: string;
	bytes: number | null;
}

export interface KeysMemoryResult {
	items: KeysMemoryItem[];
}

export async function getKeysMemory(connectionId: string, keys: string[]): Promise<KeysMemoryResult> {
	assertMemoryKeysLimit(keys);
	if (keys.length === 0) return {items: []};
	const client = await getClient(connectionId);
	const pipeline = client.pipeline();
	for (const key of keys) {
		pipeline.call("MEMORY", "USAGE", key);
	}
	try {
		const rows = await pipeline.exec();
		return {items: foldMemoryUsagePipeline(keys, rows)};
	} catch {
		return {items: keys.map((key) => ({key, bytes: null}))};
	}
}

import {
	executeRedisBatch,
	forceRedisBatchWrites,
	type BatchRedisClient,
	type RedisBatchRequest,
	type RedisBatchWrite
} from "./redisBatch.js";

export type {
	RedisBatchMismatch,
	RedisBatchRequest,
	RedisBatchResponse,
	RedisBatchTargetResult,
	RedisBatchWrite,
	RedisBatchWriteType
} from "./redisBatch.js";

function batchClient(scope: string): Promise<BatchRedisClient> {
	return getClient(scope) as unknown as Promise<BatchRedisClient>;
}

export function executeBatch(body: RedisBatchRequest) {
	return executeRedisBatch(batchClient, body);
}

export function forceBatch(items: {connectionId: string; db: number; write: RedisBatchWrite}[]) {
	return forceRedisBatchWrites(batchClient, items);
}
