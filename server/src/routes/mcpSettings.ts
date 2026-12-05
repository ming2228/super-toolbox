import {realpath, stat} from "node:fs/promises";
import {isAbsolute, parse} from "node:path";
import type {FastifyInstance, FastifyRequest} from "fastify";
import {z} from "zod";
import {MCP_PERMISSIONS} from "../../../shared/mcpPermissions.js";
import {Result} from "../entity/Result.js";
import {listLanIpv4Addresses} from "../utils/lanAddresses.js";
import {
	createMcpKey, deleteMcpKey, listMcpKeys, listMcpLogDirectories, readMcpKeyToken, saveMcpLogDirectories, updateMcpKey
} from "../utils/mcpSettingsStore.js";
import {isUserKeyEnabled} from "../utils/vaultDb.js";
import {getVaultBrowserSessionExpiry} from "../utils/vaultSession.js";
import {resolveActiveKeyMaterial} from "../utils/vaultService.js";

const permissions = z.array(z.enum(MCP_PERMISSIONS.map((permission) => permission.value))).min(1).max(MCP_PERMISSIONS.length);
const newKey = z.object({
	name: z.string().trim().min(1).max(80),
	permissions
});
const keyPatch = z.object({enabled: z.boolean().optional(), permissions: permissions.optional()})
	.refine((value) => value.enabled !== undefined || value.permissions !== undefined);
const directories = z.object({paths: z.array(z.string().trim().min(1).max(4096)).max(32)});

function mcpAddresses(request: FastifyRequest): string[] {
	const port = request.raw.socket.localPort ?? (Number(process.env.PORT) || 3000);
	return listLanIpv4Addresses().map((address) => `http://${address}:${port}/mcp`);
}

async function canonicalDirectory(path: string): Promise<string> {
	if (!isAbsolute(path)) throw new Error("请输入日志目录的绝对路径");
	const resolved = await realpath(path).catch(() => null);
	if (!resolved || !(await stat(resolved).catch(() => null))?.isDirectory()) {
		throw new Error("日志目录不存在或无法读取");
	}
	if (parse(resolved).root === resolved) throw new Error("请选择文件系统根目录下的具体日志目录");
	return resolved;
}

export async function mcpSettingsRoutes(fastify: FastifyInstance) {
	fastify.addHook("onRequest", async (request, reply) => {
		reply.header("Cache-Control", "no-store");
		const site = request.headers["sec-fetch-site"];
		const writes = request.method !== "GET" && request.method !== "HEAD";
		if ((site && site !== "same-origin" && site !== "none") ||
			(writes && request.headers["x-node-tools-mcp-settings"] !== "1")) {
			return reply.send(Result.error(403, "请求来源未授权"));
		}
		if (!isUserKeyEnabled() || !getVaultBrowserSessionExpiry(request.headers.cookie, writes)) {
			return reply.send(Result.error(403, "请先解锁 Vault"));
		}
	});

	fastify.get("/", async (request) => {
		const vaultExpiresAt = getVaultBrowserSessionExpiry(request.headers.cookie);
		if (!vaultExpiresAt) return Result.error(403, "请先解锁 Vault");
		return Result.ok({
			addresses: mcpAddresses(request),
			keys: listMcpKeys(),
			logDirectories: listMcpLogDirectories(),
			vaultRemainingMs: Math.max(0, vaultExpiresAt - Date.now())
		});
	});

	fastify.post("/keys", async (request) => {
		const parsed = newKey.safeParse(request.body);
		if (!parsed.success) return Result.error(400, "请输入密钥名称并选择至少一项权限");
		return Result.ok(createMcpKey(parsed.data.name, parsed.data.permissions, resolveActiveKeyMaterial()));
	});

	fastify.patch<{Params: {id: string}}>("/keys/:id", async (request) => {
		const parsed = keyPatch.safeParse(request.body);
		if (!parsed.success) return Result.error(400, "无效的密钥状态或权限");
		if (!updateMcpKey(request.params.id, parsed.data)) return Result.error(404, "MCP 密钥不存在");
		return Result.ok(null);
	});

	fastify.post<{Params: {id: string}}>("/keys/:id/copy", async (request) => {
		try {
			const token = readMcpKeyToken(request.params.id, resolveActiveKeyMaterial());
			if (token === undefined) return Result.error(404, "MCP 密钥不存在");
			if (token === null) return Result.error(409, "此旧密钥只保存了哈希，无法复制完整密钥");
			return Result.ok({token});
		} catch {
			return Result.error(500, "无法读取完整密钥");
		}
	});

	fastify.delete<{Params: {id: string}}>("/keys/:id", async (request) => {
		if (!deleteMcpKey(request.params.id)) return Result.error(404, "MCP 密钥不存在");
		return Result.ok(null);
	});

	fastify.put("/log-directories", async (request) => {
		const parsed = directories.safeParse(request.body);
		if (!parsed.success) return Result.error(400, "日志目录格式无效，最多可设置 32 个目录");
		try {
			const paths = await Promise.all(parsed.data.paths.map(canonicalDirectory));
			return Result.ok(saveMcpLogDirectories(paths));
		} catch (error) {
			return Result.error(400, error instanceof Error ? error.message : "日志目录无法保存");
		}
	});
}
