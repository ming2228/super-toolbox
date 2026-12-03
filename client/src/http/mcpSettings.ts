import instance from "./defaultInstance.ts";
import type {McpKeyInfo, McpLogDirectory, McpPermission} from "../../../shared/mcpPermissions.ts";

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
	setEnabled: (id: string, enabled: boolean) =>
		instance.patch<null>(`${BASE}/keys/${encodeURIComponent(id)}`, {enabled}, writeConfig),
	deleteKey: (id: string) =>
		instance.delete<null>(`${BASE}/keys/${encodeURIComponent(id)}`, writeConfig),
	saveDirectories: (paths: string[]) =>
		instance.put<McpLogDirectory[]>(`${BASE}/log-directories`, {paths}, writeConfig)
};
