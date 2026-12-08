import {createServer} from "./app.js";

const port = Number(process.env.PORT) || 3000;
const fastify = await createServer();
try {
	await fastify.listen({port, host: "0.0.0.0"});
	console.log(`Server running on http://localhost:${port}`);
} catch (error) {
	if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
		console.error(`\n端口 ${port} 已被占用。可先释放端口，或指定其他端口：PORT=3001 npm run dev:server\n`);
	} else {
		fastify.log.error(error);
	}
	process.exit(1);
}
