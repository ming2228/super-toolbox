import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/redis");
const TOKEN_KEY = "redis_unlock_token";

function authHeaders(): Record<string, string> {
	const token = sessionStorage.getItem(TOKEN_KEY);
	return token ? {"X-Config-Unlock-Token": token} : {};
}

export function saveUnlockToken(token: string) {
	if (token) sessionStorage.setItem(TOKEN_KEY, token);
	else sessionStorage.removeItem(TOKEN_KEY);
}

function getConfigStatus() {
	return defaultInstance.get<RedisTool.ConfigStatus>(BASE_URL + "/config/status");
}

function unlock(masterPassword: string) {
	return defaultInstance.post<{ token: string; expiresIn: number }>(
		BASE_URL + "/config/unlock",
		{masterPassword},
		{headers: authHeaders()}
	);
}

function lock() {
	saveUnlockToken("");
	return defaultInstance.post<null>(BASE_URL + "/config/lock", {}, {headers: authHeaders()});
}

function setMasterPassword(masterPassword: string, confirmPassword: string) {
	return defaultInstance.post<{ success: boolean }>(
		BASE_URL + "/config/master-password",
		{masterPassword, confirmPassword},
		{headers: authHeaders()}
	);
}

function removeMasterPassword(currentPassword: string) {
	return defaultInstance.del<{ success: boolean }>(BASE_URL + "/config/master-password", {
		headers: authHeaders(),
		data: {currentPassword}
	});
}

function listConnections() {
	return defaultInstance.get<RedisTool.Connection[]>(BASE_URL + "/connections", undefined, {headers: authHeaders()});
}

function createConnection(data: RedisTool.ConnectionInput) {
	return defaultInstance.post<RedisTool.Connection>(BASE_URL + "/connections", data, {headers: authHeaders()});
}

function updateConnection(id: string, data: RedisTool.ConnectionInput) {
	return defaultInstance.put<RedisTool.Connection>(BASE_URL + "/connections/" + id, data, {headers: authHeaders()});
}

function deleteConnection(id: string) {
	return defaultInstance.del<null>(BASE_URL + "/connections/" + id, {headers: authHeaders()});
}

function testConnection(id: string) {
	return defaultInstance.post<{ ok: boolean }>(BASE_URL + "/connections/" + id + "/test", {}, {headers: authHeaders()});
}

function testEphemeralConnection(data: RedisTool.ConnectionInput) {
	return defaultInstance.post<{ ok: boolean }>(BASE_URL + "/connections/test", data, {headers: authHeaders()});
}

function scanKeys(connectionId: string, body: { pattern?: string; cursor?: string; count?: number }) {
	return defaultInstance.post<RedisTool.ScanResult>(
		BASE_URL + "/connections/" + connectionId + "/keys/scan",
		body,
		{headers: authHeaders()}
	);
}

function scanKeyTree(
	connectionId: string,
	body: {filterPattern?: string; prefixPath?: string[]; cursor?: string; pageSize?: number}
) {
	return defaultInstance.post<RedisTool.ScanTreeResult>(
		BASE_URL + "/connections/" + connectionId + "/keys/scan-tree",
		body,
		{headers: authHeaders()}
	);
}

function getKeyDetail(connectionId: string, key: string) {
	return defaultInstance.get<RedisTool.KeyDetail>(
		BASE_URL + "/connections/" + connectionId + "/keys/detail",
		{key},
		{headers: authHeaders()}
	);
}

function getKeyTtl(connectionId: string, key: string) {
	return defaultInstance.get<RedisTool.KeyTtlInfo>(
		BASE_URL + "/connections/" + connectionId + "/keys/ttl",
		{key},
		{headers: authHeaders()}
	);
}

function createKey(connectionId: string, body: { key: string; type: RedisTool.KeyType; value?: unknown; ttl?: number }) {
	return defaultInstance.post<null>(BASE_URL + "/connections/" + connectionId + "/keys", body, {headers: authHeaders()});
}

function updateKey(connectionId: string, body: { key: string; value?: unknown; ttl?: number }) {
	return defaultInstance.put<null>(BASE_URL + "/connections/" + connectionId + "/keys", body, {headers: authHeaders()});
}

function updateKeyTtl(connectionId: string, body: { key: string; ttl: number }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/ttl",
		body,
		{headers: authHeaders()}
	);
}

function deleteKey(connectionId: string, key: string) {
	return defaultInstance.del<null>(
		defaultInstance.formatUri(BASE_URL + "/connections/" + connectionId + "/keys", {key}),
		{headers: authHeaders()}
	);
}

function upsertHashField(connectionId: string, body: { key: string; field: string; value: string }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/hash/field",
		body,
		{headers: authHeaders()}
	);
}

function deleteHashField(connectionId: string, body: { key: string; field: string }) {
	return defaultInstance.del<null>(BASE_URL + "/connections/" + connectionId + "/keys/hash/field", {
		headers: authHeaders(),
		data: body
	});
}

function pushListItem(connectionId: string, body: { key: string; value: string; position?: "left" | "right" }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/list/item",
		body,
		{headers: authHeaders()}
	);
}

function deleteListItem(connectionId: string, body: { key: string; value?: string; index?: number }) {
	return defaultInstance.del<null>(BASE_URL + "/connections/" + connectionId + "/keys/list/item", {
		headers: authHeaders(),
		data: body
	});
}

function addSetMember(connectionId: string, body: { key: string; member: string }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/set/member",
		body,
		{headers: authHeaders()}
	);
}

function deleteSetMember(connectionId: string, body: { key: string; member: string }) {
	return defaultInstance.del<null>(BASE_URL + "/connections/" + connectionId + "/keys/set/member", {
		headers: authHeaders(),
		data: body
	});
}

function upsertZSetMember(connectionId: string, body: { key: string; member: string; score: number }) {
	return defaultInstance.post<null>(
		BASE_URL + "/connections/" + connectionId + "/keys/zset/member",
		body,
		{headers: authHeaders()}
	);
}

function deleteZSetMember(connectionId: string, body: { key: string; member: string }) {
	return defaultInstance.del<null>(BASE_URL + "/connections/" + connectionId + "/keys/zset/member", {
		headers: authHeaders(),
		data: body
	});
}

export default {
	saveUnlockToken,
	getConfigStatus,
	unlock,
	lock,
	setMasterPassword,
	removeMasterPassword,
	listConnections,
	createConnection,
	updateConnection,
	deleteConnection,
	testConnection,
	testEphemeralConnection,
	scanKeys,
	scanKeyTree,
	getKeyDetail,
	getKeyTtl,
	createKey,
	updateKey,
	updateKeyTtl,
	deleteKey,
	upsertHashField,
	deleteHashField,
	pushListItem,
	deleteListItem,
	addSetMember,
	deleteSetMember,
	upsertZSetMember,
	deleteZSetMember
};
