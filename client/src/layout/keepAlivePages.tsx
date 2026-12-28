import {lazy, memo, Suspense, type ComponentType} from "react";
import {Spin} from "antd";
import type {KeepAlivePath} from "./keepAlivePaths";
import JsonToolsPage from "../pages/JsonToolsPage";
import JsonEditorPage from "../pages/JsonEditorPage";
import TencentCosPage from "../pages/TencentCosPage";
import ImageToolsPage from "../pages/ImageToolsPage";
import BatchDownloadPage from "../pages/BatchDownloadPage";
import IconfontPage from "../pages/IconfontPage";
import RedisPage from "../pages/RedisPage";
import CodeConvertPage from "../pages/CodeConvertPage";
import DbMigratePage from "../pages/DbMigratePage";
import LanShareConfigPage from "../pages/LanShareConfigPage";
import DocumentViewerPage from "../pages/DocumentViewerPage";
import LogAnalyzerPage from "../pages/LogAnalyzerPage";
import QuickSqlPage from "../pages/QuickSqlPage";
import HttpClientPage from "../pages/HttpClientPage";
import ProjectRunnerPage from "../pages/ProjectRunnerPage";
import McpSettingsPage from "../pages/McpSettingsPage";
import GitPage from "../pages/GitPage";

const MindMapPage = lazy(() => import("../pages/MindMapPage"));
const DatabaseManagerPage = lazy(() => import("../pages/DatabaseManagerPage"));
const AiPage = lazy(() => import("../pages/AiPage"));

function keep(Page: ComponentType): ComponentType {
	return memo(Page);
}

export const KEEP_ALIVE_PAGES: Record<KeepAlivePath, ComponentType> = {
	"/json-tools": keep(JsonToolsPage),
	"/json-editor": keep(JsonEditorPage),
	"/tencent-cos": keep(TencentCosPage),
	"/image-tools": keep(ImageToolsPage),
	"/batch-download": keep(BatchDownloadPage),
	"/iconfont": keep(IconfontPage),
	"/redis": keep(RedisPage),
	"/database-manager": keep(() => (
		<Suspense fallback={<Spin style={{margin: 16}} />}>
			<DatabaseManagerPage />
		</Suspense>
	)),
	"/code-convert": keep(CodeConvertPage),
	"/db-migrate": keep(DbMigratePage),
	"/lan-share": keep(LanShareConfigPage),
	"/document-viewer": keep(DocumentViewerPage),
	"/mind-map": keep(() => (
		<Suspense fallback={<Spin style={{margin: 16}} />}>
			<MindMapPage />
		</Suspense>
	)),
	"/log-analyzer": keep(LogAnalyzerPage),
	"/quick-sql": keep(QuickSqlPage),
	"/http-client": keep(HttpClientPage),
	"/project-runner": keep(ProjectRunnerPage),
	"/mcp-settings": keep(McpSettingsPage),
	"/git": keep(GitPage),
	"/ai": keep(() => (
		<Suspense fallback={<Spin style={{margin: 16}} />}>
			<AiPage />
		</Suspense>
	)),
};
