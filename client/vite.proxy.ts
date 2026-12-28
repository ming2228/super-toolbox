import type {IncomingMessage} from "node:http";

/** 浏览器地址栏打开的前端路由，勿转发到 API（勿与 /json API 前缀混淆） */
const SPA_HTML_ROUTES = new Set([
	"/accounts",
	"/iconfont",
	"/redis",
	"/json-tools",
	"/json-editor",
	"/code-convert",
	"/db-migrate",
	"/lan-share",
	"/tencent-cos",
	"/image-tools",
	"/document-viewer",
	"/vault",
	"/quick-sql",
	"/http-client",
	"/git",
	"/ai"
]);

function isBrowserPageNavigation(req: IncomingMessage): boolean {
	if (req.method !== "GET") return false;
	const accept = req.headers.accept ?? "";
	return accept.includes("text/html");
}

/** Vite 代理：API 请求走后端，直接访问 /redis 等前端路由仍由 SPA 处理 */
export function apiProxy(target = "http://127.0.0.1:47864") {
	return {
		target,
		changeOrigin: false,
		xfwd: true,
		bypass(req: IncomingMessage) {
			const url = (req.url ?? "").split("?")[0];
			if (isBrowserPageNavigation(req) && SPA_HTML_ROUTES.has(url)) {
				return "/index.html";
			}
			// /share/:project 浏览页：仅 HTML 导航走 SPA，勿转发到 API
			if (isBrowserPageNavigation(req) && (url === "/share" || url.startsWith("/share/"))) {
				return "/index.html";
			}
			return undefined;
		}
	};
}
