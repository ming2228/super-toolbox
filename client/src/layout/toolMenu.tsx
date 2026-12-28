import {
	ApiOutlined,
	ApartmentOutlined,
	BranchesOutlined,
	CodeOutlined,
	CloudOutlined,
	CloudSyncOutlined,
	ConsoleSqlOutlined,
	DatabaseOutlined,
	DownloadOutlined,
	EditOutlined,
	FileTextOutlined,
	FileSearchOutlined,
	FontSizeOutlined,
	PictureOutlined,
	PlayCircleOutlined,
	RobotOutlined,
	SettingOutlined,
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
	{path: "/image-tools", title: "图片处理", icon: PictureOutlined},
	{path: "/batch-download", title: "批量下载", icon: DownloadOutlined},
	{path: "/iconfont", title: "SVG → Iconfont", icon: FontSizeOutlined},
	{path: "/redis", title: "Redis 管理", icon: DatabaseOutlined},
	{path: "/database-manager", title: "数据库管理", icon: DatabaseOutlined},
	{path: "/code-convert", title: "代码转换", icon: SwapOutlined},
	{path: "/db-migrate", title: "数据库迁移", icon: CloudSyncOutlined},
	{path: "/lan-share", title: "局域网共享", icon: ShareAltOutlined},
	{path: "/document-viewer", title: "文档阅读", icon: FileTextOutlined},
	{path: "/mind-map", title: "脑图 / 流程图", icon: ApartmentOutlined},
	{path: "/log-analyzer", title: "日志分析", icon: FileSearchOutlined},
	{path: "/quick-sql", title: "快速 SQL", icon: ConsoleSqlOutlined},
	{path: "/http-client", title: "HTTP 客户端", icon: ApiOutlined},
	{path: "/project-runner", title: "项目运行", icon: PlayCircleOutlined},
	{path: "/mcp-settings", title: "MCP 设置", icon: SettingOutlined},
	{path: "/git", title: "Git", icon: BranchesOutlined},
	{path: "/ai", title: "AI 集成", icon: RobotOutlined},
];
