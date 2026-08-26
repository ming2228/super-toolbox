import {
	CodeOutlined,
	CloudOutlined,
	CloudSyncOutlined,
	ConsoleSqlOutlined,
	DatabaseOutlined,
	EditOutlined,
	FileTextOutlined,
	FontSizeOutlined,
	LockOutlined,
	ShareAltOutlined,
	SwapOutlined,
} from "@ant-design/icons";
import type {ComponentType} from "react";
import type {KeepAlivePath} from "./keepAlivePaths";

export type ToolMenuItem = {
	path: KeepAlivePath;
	title: string;
	icon: ComponentType;
};

export const TOOL_MENU_ITEMS: ToolMenuItem[] = [
	{path: "/json-tools", title: "字符串工具", icon: CodeOutlined},
	{path: "/json-editor", title: "JSON 编辑器", icon: EditOutlined},
	{path: "/tencent-cos", title: "腾讯 COS", icon: CloudOutlined},
	{path: "/iconfont", title: "SVG → Iconfont", icon: FontSizeOutlined},
	{path: "/redis", title: "Redis 管理", icon: DatabaseOutlined},
	{path: "/code-convert", title: "代码转换", icon: SwapOutlined},
	{path: "/db-migrate", title: "数据库迁移", icon: CloudSyncOutlined},
	{path: "/lan-share", title: "局域网共享", icon: ShareAltOutlined},
	{path: "/document-viewer", title: "文档阅读", icon: FileTextOutlined},
	{path: "/quick-sql", title: "快速 SQL", icon: ConsoleSqlOutlined},
];

export const VAULT_MENU_ITEM: ToolMenuItem = {
	path: "/vault",
	title: "密钥",
	icon: LockOutlined,
};
