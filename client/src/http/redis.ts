import type {RedisSelection} from "../utils/redisSelection.ts";
import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/redis");

function getConfigStatus() {
	return defaultInstance.get<RedisTool.ConfigStatus>(BASE_URL + "/config/status");
}

function listConnections() {
	return defaultInstance.get<RedisTool.Connection[]>(BASE_URL + "/connections");
}

function createConnection(data: RedisTool.ConnectionInput) {
	return defaultInstance.post<RedisTool.Connection>(BASE_URL + "/connections", data);
}

function updateConnection(id: string, data: RedisTool.ConnectionInput) {
	return defaultInstance.post<RedisTool.Connection>(
		BASE_URL + "/connections/" + id + "/update",
		data
	);
}

function deleteConnection(id: string) {
	return defaultInstance.post<null>(BASE_URL + "/connections/" + id + "/delete", {});
}

function testConnection(id: string) {
	return defaultInstance.post<{ ok: boolean }>(BASE_URL + "/connections/" + id + "/test", {});
}

function testEphemeralConnection(data: RedisTool.ConnectionInput) {
	return defaultInstance.post<{ ok: boolean }>(BASE_URL + "/connections/test", data);
}

function getOverview(connectionId: string) {
	const id = connectionId.includes("::db:") ? connectionId.slice(0, connectionId.indexOf("::db:")) : connectionId;
	return defaultInstance.get<RedisTool.Overview>(BASE_URL + "/connections/" + id + "/overview");
}

function scanKeys(connectionId: string, body: { pattern?: string; cursor?: string; count?: number }) {
	return defaultInstance.post<RedisTool.ScanResult>(
		BASE_URL + "/connections/" + connectionId + "/keys/scan",
		body
	);
}

function scanKeyTree(
	connectionId: string,
	body: {filterPattern?: string; prefixPath?: string[]; cursor?: string; pageSize?: number}
) {
	return defaultInstance.post<RedisTool.ScanTreeResult>(
		BASE_URL + "/connections/" + connectionId + "/keys/scan-tree",
		body
	);
}

function getKeysMemory(scope: string, body: {keys: string[]}) {
	return defaultInstance.post<{items: {key: string; bytes: number | null}[]}>(
		BASE_URL + "/connections/" + scope + "/keys/memory",
		body
	);
}

function getKeyDetail(connectionId: string, key: string) {
	return defaultInstance.get<RedisTool.KeyDetail>(
		BASE_URL + "/connections/" + connectionId + "/keys/detail",
		{key}
	);
}

function getKeyTtl(connectionId: string, key: string) {
	return defaultInstance.get<RedisTool.KeyTtlInfo>(
		BASE_URL + "/connections/" + connectionId + "/keys/ttl",
		{key}
	);
}

function createKey(connectionId: string, body: { key: string; type: RedisTool.KeyType; value?: unknown; encoding?: "binary" | "utf8"; ttl?: number }) {
	return defaultInstance.post<null>(BASE_URL + "/connections/" + connectionId + "/keys", body);
}

function updateKey(connectionId: string, body: { key: string; value?: unknown; encoding?: "binary" | "utf8"; ttl?: number }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/update",
		body
	);
}

function updateKeyTtl(connectionId: string, body: { key: string; ttl: number }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/ttl",
		body
	);
}

function deleteKey(connectionId: string, key: string) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/delete",
		{key}
	);
}

export type DeleteTaskProgress = {
	taskId: string;
	scanned: number;
	deleted: number;
	skipped: number;
	done: boolean;
	stopped: boolean;
	error?: string;
};

export type DeleteTaskRequest =
	| ({action: "start"; filterPattern: string} & RedisSelection)
	| {action: "step" | "stop"; taskId: string};

function deleteTask(connectionId: string, body: DeleteTaskRequest) {
	return defaultInstance.post<DeleteTaskProgress>(
		BASE_URL + "/connections/" + connectionId + "/keys/delete-task",
		body
	);
}

function deleteKeysByFolder(
	connectionId: string,
	body: {prefixPath: string[]; filterPattern?: string}
) {
	return defaultInstance.post<{deleted: number}>(
		BASE_URL + "/connections/" + connectionId + "/keys/delete-folder",
		body
	);
}

function upsertHashField(connectionId: string, body: { key: string; field: string; value: string }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/hash/field",
		body
	);
}

function deleteHashField(connectionId: string, body: { key: string; field: string }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/hash/field/delete",
		body
	);
}

function pushListItem(connectionId: string, body: { key: string; value: string; position?: "left" | "right" }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/list/item",
		body
	);
}

function deleteListItem(connectionId: string, body: { key: string; value?: string; index?: number }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/list/item/delete",
		body
	);
}

function addSetMember(connectionId: string, body: { key: string; member: string }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/set/member",
		body
	);
}

function deleteSetMember(connectionId: string, body: { key: string; member: string }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/set/member/delete",
		body
	);
}

function upsertZSetMember(connectionId: string, body: { key: string; member: string; score: number }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/zset/member",
		body
	);
}

function deleteZSetMember(connectionId: string, body: { key: string; member: string }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/zset/member/delete",
		body
	);
}

function runBatch(body: RedisTool.RedisBatchRequest) {
	return defaultInstance.post<RedisTool.RedisBatchResponse>(BASE_URL + "/batch", body);
}

function forceBatch(body: {items: RedisTool.RedisBatchForceItem[]}) {
	return defaultInstance.post<RedisTool.RedisBatchForceResult>(BASE_URL + "/batch/force", body);
}

export default {
	getConfigStatus,
	listConnections,
	createConnection,
	updateConnection,
	deleteConnection,
	testConnection,
	testEphemeralConnection,
	getOverview,
	scanKeys,
	scanKeyTree,
	getKeysMemory,
	getKeyDetail,
	getKeyTtl,
	createKey,
	updateKey,
	updateKeyTtl,
	deleteKey,
	deleteTask,
	deleteKeysByFolder,
	upsertHashField,
	deleteHashField,
	pushListItem,
	deleteListItem,
	addSetMember,
	deleteSetMember,
	upsertZSetMember,
	deleteZSetMember,
	runBatch,
	forceBatch
};
