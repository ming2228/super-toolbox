import instance from "./defaultInstance.ts";
import type {McpKeyInfo, McpKeyPatch, McpLogDirectory, McpPermission} from "../../../shared/mcpPermissions.ts";

export type McpLan = {serviceEnabled: boolean; enabled: boolean; addresses: string[]};

export type McpSettings = {
	isRoot: boolean;
	allowedPermissions: McpPermission[];
	addresses: string[];
	keys: McpKeyInfo[];
	logDirectories: McpLogDirectory[];
};

const BASE = "/mcpSettings";
const writeConfig = {headers: {"X-Super-Toolbox-MCP-Settings": "1"}};

export default {
	getLan: () => instance.get<McpLan>(BASE + "/lan"),
	setService: (serviceEnabled: boolean) => instance.put<McpLan>(BASE + "/lan", {serviceEnabled}, writeConfig),
	setLan: (enabled: boolean) => instance.put<McpLan>(BASE + "/lan", {enabled}, writeConfig),
	get: () => instance.get<McpSettings>(`${BASE}/`, undefined, {timeout: 15_000}),
	createKey: (data: {name: string; permissions: McpPermission[]}) =>
		instance.post<{key: McpKeyInfo; token: string}>(`${BASE}/keys`, data, writeConfig),
	updateKey: (id: string, data: McpKeyPatch) =>
		instance.patch<null>(`${BASE}/keys/${encodeURIComponent(id)}`, data, writeConfig),
	deleteKey: (id: string) =>
		instance.delete<null>(`${BASE}/keys/${encodeURIComponent(id)}`, writeConfig),
	saveDirectories: (paths: string[]) =>
		instance.put<McpLogDirectory[]>(`${BASE}/log-directories`, {paths}, writeConfig)
};
