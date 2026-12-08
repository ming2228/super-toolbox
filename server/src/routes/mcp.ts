import {hostHeaderValidation} from "@modelcontextprotocol/fastify";
import {createMcpHandler, McpServer, type AuthInfo} from "@modelcontextprotocol/server";
import type {FastifyInstance, FastifyRequest} from "fastify";
import {registerDatabaseTools} from "../mcp/databaseTools.js";
import {registerHttpTools} from "../mcp/httpTools.js";
import {registerLogTools} from "../mcp/logTools.js";
import {registerRedisTools} from "../mcp/redisTools.js";
import {registerStringTools} from "../mcp/stringTools.js";
import {toolRegistrar} from "../mcp/tools.js";
import {listLanIpv4Addresses} from "../utils/lanAddresses.js";
import {httpClientAccessFromRequest} from "../utils/httpClientNetworkAccess.js";
import {mcpKeyFromAuthorization} from "../utils/mcpSettingsStore.js";
import {onMysqlConnChange} from "../utils/mysqlConnStore.js";
import {MysqlWorkbench} from "../utils/mysqlWorkbench.js";

export async function mcpRoutes(fastify: FastifyInstance) {
	const credentials = new WeakMap<FastifyRequest, AuthInfo>();
	const databaseWorkbench = new MysqlWorkbench(true);
	const stopWatchingConnections = onMysqlConnChange((id) => databaseWorkbench.forget(id));
	const mcp = createMcpHandler(({authInfo}) => {
		const scopes = authInfo?.scopes ?? [];
		const server = new McpServer({name: "node-tools", version: "1.0.0"});
		const tool = toolRegistrar(server, scopes);
		registerStringTools(tool);
		registerRedisTools(tool, scopes);
		registerLogTools(tool);
		const networkAccess = authInfo?.extra?.httpNetworkAccess === "allow-loopback" ? "allow-loopback" : "deny-loopback";
		registerHttpTools(tool, scopes, networkAccess);
		if (authInfo?.clientId) registerDatabaseTools(tool, scopes, authInfo.clientId, databaseWorkbench);
		return server;
	});

	fastify.addHook("onClose", async () => {
		stopWatchingConnections();
		databaseWorkbench.close();
		await mcp.close();
	});
	fastify.route({
		method: ["POST", "GET", "DELETE"],
		url: "/mcp",
		bodyLimit: 1024 * 1024,
		onRequest: async (request, reply) => {
			await hostHeaderValidation(["localhost", "127.0.0.1", "[::1]", ...listLanIpv4Addresses()])(request, reply);
			if (reply.sent) return;
			reply.header("Cache-Control", "no-store");
			const origin = request.headers.origin;
			if (origin && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`) {
				return reply.code(403).send({
					jsonrpc: "2.0", id: null, error: {code: -32000, message: "请求来源未授权"}
				});
			}
			const authorization = request.headers.authorization;
			const key = mcpKeyFromAuthorization(authorization);
			if (!key) {
				return reply.header("WWW-Authenticate", 'Bearer realm="node-tools"').code(401).send({
					jsonrpc: "2.0", id: null, error: {code: -32000, message: "MCP 密钥无效、已禁用或已删除"}
				});
			}
			credentials.set(request, {
				token: authorization!.slice(7),
				clientId: key.id,
				scopes: key.permissions,
				extra: {httpNetworkAccess: httpClientAccessFromRequest(request)}
			});
		},
		handler: async (request, reply) => {
			const controller = new AbortController();
			reply.raw.once("close", () => {
				if (!reply.raw.writableFinished) controller.abort();
			});
			const headers = new Headers();
			for (const [name, value] of Object.entries(request.headers)) {
				if (Array.isArray(value)) {
					for (const item of value) headers.append(name, item);
				} else if (value !== undefined) {
					headers.set(name, String(value));
				}
			}
			const webRequest = new Request(`${request.protocol}://${request.headers.host}${request.url}`, {
				method: request.method, headers, signal: controller.signal
			});
			const response = await mcp.fetch(webRequest, {authInfo: credentials.get(request), parsedBody: request.body});
			return reply.send(response);
		}
	});
}
