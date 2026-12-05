import type {FastifyReply, FastifyRequest} from "fastify";
import {Result} from "../entity/Result.js";

export const mcpDatabaseHttpDenied = "MCP 无权访问数据库配置管理接口，请使用数据库 MCP 工具";

export function isMcpProtectedHttpPath(pathname: string): boolean {
	let path: string;
	try {
		path = decodeURIComponent(pathname);
	} catch {
		return true;
	}
	// Include administrative routes exposed under a reverse proxy prefix.
	return /\/(?:mysqlConn|databaseManager|dbMigrate|dataShare|httpClient)(?:\/|$)/i.test(path) ||
		/\/vault\/(?:reset-to-default|wipe-reset|set-key|modify-key)(?:\/|$)/i.test(path);
}

export async function rejectMcpDatabaseHttp(request: FastifyRequest, reply: FastifyReply) {
	if (/^Bearer\s+ntmcp_/i.test(request.headers.authorization ?? "") &&
		isMcpProtectedHttpPath(request.url.split("?", 1)[0]!)) {
		return reply.code(403).send(Result.error(403, mcpDatabaseHttpDenied));
	}
}
