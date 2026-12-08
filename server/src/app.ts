import fs from "fs";
import path from "path";
import {fileURLToPath} from "url";
import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import {formatRoutes} from "./routes/format.js";
import {tencentCosRoutes} from "./routes/tencentCos.js";
import {iconfontRoutes} from "./routes/iconfont.js";
import {redisRoutes} from "./routes/redis.js";
import {codeConvertRoutes} from "./routes/codeConvert.js";
import {dbMigrateRoutes} from "./routes/dbMigrate.js";
import {localFilesRoutes} from "./routes/localFiles.js";
import {documentViewerRoutes} from "./routes/documentViewer.js";
import {vaultRoutes} from "./routes/vault.js";
import {jsonEditorRoutes} from "./routes/jsonEditor.js";
import {mindMapRoutes} from "./routes/mindMap.js";
import {quickSqlRoutes} from "./routes/quickSql.js";
import {mysqlConnRoutes} from "./routes/mysqlConn.js";
import {databaseManagerRoutes} from "./routes/databaseManager.js";
import {dataShareRoutes} from "./routes/dataShare.js";
import {httpClientRoutes} from "./routes/httpClient.js";
import {gitRoutes} from "./routes/git.js";
import {imageToolsRoutes} from "./routes/imageTools.js";
import {batchDownloadRoutes} from "./routes/batchDownload.js";
import {mcpRoutes} from "./routes/mcp.js";
import {mcpSettingsRoutes} from "./routes/mcpSettings.js";
import {ensureSqliteDir} from "./utils/sqlitePath.js";
import {ensureVaultDb} from "./utils/vaultDb.js";
import {isLoopbackProxyAddress} from "./utils/lanReceiveInbox.js";
import {rejectMcpDatabaseHttp} from "./utils/mcpDatabaseHttp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

type ServerOptions = {
	clientDist?: string;
	desktop?: {token: string; port: number};
};

export async function createServer(options: ServerOptions = {}) {
	// 确保项目根目录 .sqlite/ 存在（各 store 打开库时再建表）
	ensureSqliteDir();
	ensureVaultDb();

	const MAX_BODY_BYTES = 1024 * 1024 * 1024; // 1GB，Fastify 没有「不限制」，与 multipart 单文件上限一致

	const fastify = Fastify({
		bodyLimit: MAX_BODY_BYTES,
		trustProxy: options.desktop ? false : isLoopbackProxyAddress,
		logger: {
			transport: {
				target: "pino-pretty",
				options: {
					colorize: true
				}
			}
		}
	});

	if (options.desktop) {
		const {port, token} = options.desktop;
		const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
		fastify.addHook("onRequest", async (request, reply) => {
			const host = request.headers.host ?? "";
			const origin = request.headers.origin;
			const site = request.headers["sec-fetch-site"];
			const isMcp = request.url.split("?")[0] === "/mcp";
			if (!hosts.has(host) || (origin && origin !== `http://${host}`) ||
				(site && site !== "same-origin" && site !== "none") ||
				(!isMcp && request.headers["x-node-tools-desktop"] !== token)) {
				return reply.code(403).send({code: 403, message: "请求来源未授权"});
			}
		});
	}

	// 注册插件
	await fastify.register(cors, {
		origin: !options.desktop,
		methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
		allowedHeaders: ["Content-Type", "Authorization", "X-Config-Unlock-Token", "Range"],
		exposedHeaders: ["Content-Type", "Accept-Ranges", "Content-Range", "Content-Length"]
	});
	await fastify.register(multipart, {
		limits: {
			fileSize: MAX_BODY_BYTES,
			fieldSize: MAX_BODY_BYTES,
			files: 10000
		}
	});
	fastify.addHook("onRequest", rejectMcpDatabaseHttp);

	// 注册路由
	await fastify.register(formatRoutes, {prefix: "/json"});
	await fastify.register(tencentCosRoutes, {prefix: "/tencentCos"});
	await fastify.register(iconfontRoutes, {prefix: "/iconfont"});
	await fastify.register(redisRoutes, {prefix: "/redis"});
	await fastify.register(codeConvertRoutes, {prefix: "/codeConvert"});
	await fastify.register(dbMigrateRoutes, {prefix: "/dbMigrate"});
	await fastify.register(localFilesRoutes, {prefix: "/localFiles"});
	await fastify.register(documentViewerRoutes, {prefix: "/documentViewer"});
	await fastify.register(vaultRoutes, {prefix: "/vault"});
	await fastify.register(jsonEditorRoutes, {prefix: "/jsonEditor"});
	await fastify.register(mindMapRoutes, {prefix: "/mindMap"});
	await fastify.register(quickSqlRoutes, {prefix: "/quickSql"});
	await fastify.register(mysqlConnRoutes, {prefix: "/mysqlConn"});
	await fastify.register(databaseManagerRoutes, {prefix: "/databaseManager"});
	await fastify.register(dataShareRoutes, {prefix: "/dataShare"});
	await fastify.register(httpClientRoutes, {prefix: "/httpClient"});
	await fastify.register(gitRoutes, {prefix: "/git"});
	await fastify.register(imageToolsRoutes, {prefix: "/imageTools"});
	await fastify.register(batchDownloadRoutes, {prefix: "/batchDownload"});
	await fastify.register(mcpSettingsRoutes, {prefix: "/mcpSettings", desktop: Boolean(options.desktop)});
	await fastify.register(mcpRoutes);

	// 服务端公共资源目录：挂载为 /static/（先于 client SPA 静态目录注册）
	const serverAssetsDir = path.join(__dirname, "assets");

	if (fs.existsSync(serverAssetsDir)) {
		const fastifyStatic = (await import("@fastify/static")).default;

		await fastify.register(fastifyStatic, {
			root: serverAssetsDir,
			prefix: "/assets/",
			decorateReply: false
		});
	}

	// 前端 SPA：npm run build 输出到 server/src/assets/html/dist
	const clientDist = options.clientDist ?? path.join(__dirname, "assets/html/dist");
	const isProduction = process.env.NODE_ENV === "production";

	if (fs.existsSync(clientDist)) {
		const fastifyStatic = (await import("@fastify/static")).default;

		await fastify.register(fastifyStatic, {
			root: clientDist,
			prefix: "/"
		});

		// SPA fallback：区分前端路由与 API 前缀（/redis、/iconfont 等既可能是页面也可能是 API）
		const SPA_ROUTES = new Set([
			"/",
			"/json-tools",
			"/json-editor",
			"/tencent-cos",
			"/image-tools",
			"/batch-download",
			"/iconfont",
			"/redis",
			"/database-manager",
			"/code-convert",
			"/db-migrate",
			"/lan-share",
			"/document-viewer",
			"/mind-map",
			"/log-analyzer",
			"/quick-sql",
			"/http-client",
			"/mcp-settings",
			"/git",
			"/vault",
			"/lan-receive",
			"/lan-upload"
		]);
		const API_PREFIXES = [
			"/databaseManager",
			"/json",
			"/jsonEditor",
			"/mindMap",
			"/tencentCos",
			"/iconfont",
			"/redis",
			"/codeConvert",
			"/dbMigrate",
			"/localFiles",
			"/documentViewer",
			"/vault",
			"/quickSql",
			"/mysqlConn",
			"/dataShare",
			"/httpClient",
			"/mcp",
			"/mcpSettings",
			"/imageTools",
			"/batchDownload",
			"/git",
			"/assets"
		];

		fastify.setNotFoundHandler((request, reply) => {
			const url = request.url.split("?")[0];
			const isHtmlNavigation =
				request.method === "GET" && (request.headers.accept?.includes("text/html") ?? false);

			if (isHtmlNavigation && SPA_ROUTES.has(url)) {
				return reply.sendFile("index.html");
			}

			if (API_PREFIXES.some((p) => url === p || url.startsWith(p + "/"))) {
				return reply.status(404).send({code: 404, message: "Not Found"});
			}

			if (isHtmlNavigation) {
				return reply.sendFile("index.html");
			}

			return reply.status(404).send({code: 404, message: "Not Found"});
		});
	} else if (options.desktop) {
		throw new Error("桌面端前端产物缺失，请在项目根目录运行 pnpm build");
	} else if (isProduction) {
		console.warn(
			"[node-tools] server/src/assets/html/dist 不存在，请先执行 npm run build"
		);
	} else {
		console.log(
			"[node-tools] 开发模式：API http://localhost:3000 ，前端 http://localhost:5173"
		);
	}

	return fastify;
}
