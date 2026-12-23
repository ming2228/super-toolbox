export const MCP_DATABASE_PERMISSIONS = [
	{value: "database.read", label: "数据库读取"},
	{value: "database.insert", label: "数据库插入"},
	{value: "database.update", label: "数据库更新"},
	{value: "database.delete", label: "数据库删除行"},
	{value: "database.drop", label: "数据库删除对象"}
] as const;

export type McpDatabasePermission = typeof MCP_DATABASE_PERMISSIONS[number]["value"];

export const MCP_PERMISSIONS = [
	{value: "strings", label: "字符串工具"},
	{value: "redis.read", label: "Redis 读取"},
	{value: "redis.write", label: "Redis 写入"},
	{value: "redis.delete", label: "Redis 删除"},
	{value: "logs.read", label: "日志分析"},
	{value: "http.read", label: "HTTP 查询"},
	{value: "http.execute", label: "HTTP 执行"},
	...MCP_DATABASE_PERMISSIONS,
	{value: "project.query", label: "项目运行（查询权限）"},
	{value: "project.full", label: "项目运行（完整权限）"},
	{value: "project.debug", label: "Java 项目调试（仅本机）"}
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
};

export type McpLogDirectory = {id: string; path: string; name: string};
