const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function start() {
	const port = Number(process.env.PORT);
	const token = process.env.NODE_TOOLS_DESKTOP_TOKEN;
	if (!process.parentPort || !token) throw new Error("请从桌面 App 启动本机服务");
	const entry = path.join(__dirname, "runtime/server/src/app.js");
	const {register} = await import("tsx/esm/api");
	register();
	const {createServer} = await import(pathToFileURL(entry).href);
	const server = await createServer({
		clientDist: path.join(__dirname, "dist"),
		desktop: {port, token}
	});
	process.parentPort.once("message", async ({data}) => {
		if (data !== "shutdown") return;
		try {
			await server.close();
		} finally {
			process.exit(0);
		}
	});
	await server.listen({port, host: "127.0.0.1"});
	process.parentPort.postMessage({type: "ready"});
}

start().catch(error => {
	const message = error.code === "EADDRINUSE"
		? `本机服务端口 ${process.env.PORT} 已被占用，可以用 NODE_TOOLS_DESKTOP_PORT 指定其他端口`
		: error.message;
	process.parentPort?.postMessage({type: "error", message});
	console.error(error);
	process.exit(1);
});
