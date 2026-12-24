import {MCP_PERMISSIONS, type McpPermission} from "../../../shared/mcpPermissions.ts";

export const defaultPermissions: McpPermission[] = ["strings", "redis.read", "logs.read", "http.read"];

export function isServerPermission(value: McpPermission) {
	return value === "project" || value === "git";
}

export function editablePermissions(allowed: McpPermission[], saved: McpPermission[] = []) {
	return new Set([...allowed, ...saved.filter(isServerPermission)]);
}

export function keyPermissions(allowed: McpPermission[], selected: McpPermission[], saved: McpPermission[] = []) {
	const editable = editablePermissions(allowed, saved);
	// Dormant regular grants stay hidden and retained. Dormant server grants can be unchecked.
	return MCP_PERMISSIONS.map(({value}) => value).filter(value =>
		editable.has(value) ? selected.includes(value) : saved.includes(value));
}
