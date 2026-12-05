export const MCP_PERMISSIONS = [
	{value: "strings", label: "字符串工具"},
	{value: "redis.read", label: "Redis 读取"},
	{value: "redis.write", label: "Redis 写入"},
	{value: "redis.delete", label: "Redis 删除"},
	{value: "logs.read", label: "日志分析"},
	{value: "http.read", label: "HTTP 查询"},
	{value: "http.execute", label: "HTTP 执行"}
] as const;

export type McpPermission = typeof MCP_PERMISSIONS[number]["value"];
export type McpKeyPatch = {enabled?: boolean; permissions?: McpPermission[]};

export type McpKeyInfo = {
	id: string;
	name: string;
	hint: string;
	enabled: boolean;
	permissions: McpPermission[];
	createdAt: number;
	canCopy: boolean;
};

export type McpLogDirectory = {id: string; path: string; name: string};
