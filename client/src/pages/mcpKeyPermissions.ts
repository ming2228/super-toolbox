import type {McpPermission} from "../../../shared/mcpPermissions.ts";

export function keyPermissions(allowed: McpPermission[], selected: McpPermission[], saved: McpPermission[] = []) {
	// Retain dormant permissions only if they were already saved on this key.
	return [
		...selected.filter(value => allowed.includes(value)),
		...saved.filter(value => !allowed.includes(value)),
	];
}
