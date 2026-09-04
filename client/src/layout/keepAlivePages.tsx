import type {ComponentType} from "react";
import type {KeepAlivePath} from "./keepAlivePaths";
import JsonToolsPage from "../pages/JsonToolsPage";
import JsonEditorPage from "../pages/JsonEditorPage";
import TencentCosPage from "../pages/TencentCosPage";
import ImageToolsPage from "../pages/ImageToolsPage";
import IconfontPage from "../pages/IconfontPage";
import RedisPage from "../pages/RedisPage";
import CodeConvertPage from "../pages/CodeConvertPage";
import DbMigratePage from "../pages/DbMigratePage";
import LanShareConfigPage from "../pages/LanShareConfigPage";
import DocumentViewerPage from "../pages/DocumentViewerPage";
import QuickSqlPage from "../pages/QuickSqlPage";
import HttpClientPage from "../pages/HttpClientPage";

export const KEEP_ALIVE_PAGES: Record<KeepAlivePath, ComponentType> = {
	"/json-tools": JsonToolsPage,
	"/json-editor": JsonEditorPage,
	"/tencent-cos": TencentCosPage,
	"/image-tools": ImageToolsPage,
	"/iconfont": IconfontPage,
	"/redis": RedisPage,
	"/code-convert": CodeConvertPage,
	"/db-migrate": DbMigratePage,
	"/lan-share": LanShareConfigPage,
	"/document-viewer": DocumentViewerPage,
	"/quick-sql": QuickSqlPage,
	"/http-client": HttpClientPage,
};
