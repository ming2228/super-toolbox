import instance from "./defaultInstance.ts";
import type {McpKeyInfo, McpKeyPatch, McpLogDirectory, McpPermission} from "../../../shared/mcpPermissions.ts";

export type McpSettings = {
	addresses: string[];
	keys: McpKeyInfo[];
	logDirectories: McpLogDirectory[];
	vaultRemainingMs: number;
};

const BASE = "/mcpSettings";
const writeConfig = {headers: {"X-Node-Tools-MCP-Settings": "1"}};

export default {
	get: () => instance.get<McpSettings>(`${BASE}/`),
	createKey: (data: {name: string; permissions: McpPermission[]}) =>
		instance.post<{key: McpKeyInfo; token: string}>(`${BASE}/keys`, data, writeConfig),
	updateKey: (id: string, data: McpKeyPatch) =>
		instance.patch<null>(`${BASE}/keys/${encodeURIComponent(id)}`, data, writeConfig),
	copyKey: (id: string) =>
		instance.post<{token: string}>(`${BASE}/keys/${encodeURIComponent(id)}/copy`, {}, writeConfig),
	deleteKey: (id: string) =>
		instance.delete<null>(`${BASE}/keys/${encodeURIComponent(id)}`, writeConfig),
	saveDirectories: (paths: string[]) =>
		instance.put<McpLogDirectory[]>(`${BASE}/log-directories`, {paths}, writeConfig)
};
