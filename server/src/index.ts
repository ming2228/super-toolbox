import "dotenv/config";
import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import {formatRoutes} from "./routes/format.js";
import {tencentCosRoutes} from "./routes/tencentCos.js";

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

// 静态文件服务（生产环境）
import path from "path";
import {fileURLToPath} from "url";
import fastifyStatic from "@fastify/static";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

await fastify.register(fastifyStatic, {
	root: path.join(__dirname, "../../client/dist"),
	prefix: "/"
});

// SPA fallback
fastify.setNotFoundHandler((request, reply) => {
	reply.sendFile("index.html");
});

// 启动服务器
const start = async () => {
	try {
		await fastify.listen({port: 3000, host: "0.0.0.0"});
		console.log("Server running on http://localhost:3000");
	} catch (err) {
		fastify.log.error(err);
		process.exit(1);
	}
};

start();