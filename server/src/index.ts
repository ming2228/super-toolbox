import fs from "fs";
import path from "path";
import {fileURLToPath} from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, "../..");
const envPath = path.join(rootDir, ".env");
const envExamplePath = path.join(rootDir, ".env.example");

// 如果 .env 不存在，从 .env.example 复制
if (!fs.existsSync(envPath) && fs.existsSync(envExamplePath)) {
	fs.copyFileSync(envExamplePath, envPath);
	console.log(".env created from .env.example");
}

import "dotenv/config";
import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import {formatRoutes} from "./routes/format.js";
import {tencentCosRoutes} from "./routes/tencentCos.js";
import {iconfontRoutes} from "./routes/iconfont.js";
import {redisRoutes} from "./routes/redis.js";

const fastify = Fastify({
	logger: {
		transport: {
			target: "pino-pretty",
			options: {
				colorize: true
			}
		}
	}
});

// 注册插件
await fastify.register(cors, {
	origin: true
});
await fastify.register(multipart, {
	limits: {
		fileSize: 1024 * 1024 * 1024, // 单文件最大 1GB
		files: 10000                     // 最多 10000 个文件
	}
});

// 注册路由
await fastify.register(formatRoutes, {prefix: "/json"});
await fastify.register(tencentCosRoutes, {prefix: "/tencentCos"});
await fastify.register(iconfontRoutes, {prefix: "/iconfont"});
await fastify.register(redisRoutes, {prefix: "/redis"});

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

// 静态文件服务：仅当 client/dist 存在时注册（生产或已 build）
const clientDist = path.join(rootDir, "client/dist");
const isProduction = process.env.NODE_ENV === "production";

if (fs.existsSync(clientDist)) {
	const fastifyStatic = (await import("@fastify/static")).default;

	await fastify.register(fastifyStatic, {
		root: clientDist,
		prefix: "/"
	});

	// SPA fallback（仅非 API 路径）
	fastify.setNotFoundHandler((request, reply) => {
		const url = request.url.split("?")[0];
		if (
			url.startsWith("/json") ||
			url.startsWith("/tencentCos") ||
			url.startsWith("/iconfont") ||
			url.startsWith("/redis") ||
			url.startsWith("/static")
		) {
			return reply.status(404).send({code: 404, message: "Not Found"});
		}
		return reply.sendFile("index.html");
	});
} else if (isProduction) {
	console.warn(
		"[node-tools] client/dist 不存在，请先执行 npm run build"
	);
} else {
	console.log(
		"[node-tools] 开发模式：API http://localhost:3000 ，前端 http://localhost:5173"
	);
}

const PORT = Number(process.env.PORT) || 3000;

// 启动服务器
const start = async () => {
	try {
		await fastify.listen({port: PORT, host: "0.0.0.0"});
		console.log(`Server running on http://localhost:${PORT}`);
	} catch (err) {
		const error = err as NodeJS.ErrnoException;
		if (error.code === "EADDRINUSE") {
			console.error(
				`\n端口 ${PORT} 已被占用。可先释放端口：\n  lsof -i :${PORT}\n  kill <PID>\n\n或指定其他端口：PORT=3001 npm run dev:server\n`
			);
		} else {
			fastify.log.error(err);
		}
		process.exit(1);
	}
};

start();