import {z} from "zod";
import {inputFromSaved, sendHttp, type HttpSendResult} from "../utils/httpClientSend.js";
import {getLatestSendResponse, listCollections, listEnvironments, listRequestSummaries} from "../utils/httpClientStore.js";
import {requireVaultUnlocked} from "../utils/vaultService.js";
import {identifier, type RegisterMcpTool} from "./tools.js";
import type {HttpNetworkAccess} from "../utils/httpClientNetworkAccess.js";

const requestRef = {requestId: identifier, caseId: identifier.optional()};

function responsePreview(response: HttpSendResult) {
	return {
		status: response.status, durationMs: response.durationMs,
		contentType: response.headers["content-type"] ?? null,
		body: response.body.slice(0, 24_000),
		truncated: response.truncated || response.body.length > 24_000,
		assertions: response.tests.slice(0, 100),
		preRequests: response.preRequests.length, postRequests: response.postRequests.length
	};
}

export function registerHttpTools(tool: RegisterMcpTool, scopes: readonly string[], networkAccess: HttpNetworkAccess) {
	const discoveryPermission = scopes.includes("http.read") ? "http.read" : "http.execute";
	tool(discoveryPermission, "http_list_collections", "列出 HTTP 客户端中保存的请求集合。",
		z.object({}), () => ({collections: listCollections().map(({id, name}) => ({id, name}))}));
	tool(discoveryPermission, "http_list_requests", "按集合或名称查找保存的请求和用例，返回发送所需的 ID。",
		z.object({collectionId: identifier, query: z.string().trim().max(200).optional(), offset: z.number().int().nonnegative().default(0)}),
		({collectionId, query, offset}) => {
			const search = query?.toLowerCase();
			const all = listRequestSummaries(collectionId).filter(({name, cases}) =>
				!search || name.toLowerCase().includes(search) || cases.some((item) => item.name.toLowerCase().includes(search)));
			const requests = all.slice(offset, offset + 50).map(({id, name, method, folderId, cases}) =>
				({id, name, method, folderId, cases}));
			return {requests, nextOffset: offset + requests.length < all.length ? offset + requests.length : null};
		});
	tool(discoveryPermission, "http_list_environments", "列出 HTTP 客户端可用的环境 ID 和名称。",
		z.object({}), () => ({environments: listEnvironments().map(({id, name}) => ({id, name}))}));
	tool("http.read", "http_latest_response", "查看指定请求或用例最近一次保存的响应。",
		z.object(requestRef), ({requestId, caseId}) => {
			requireVaultUnlocked();
			const response = getLatestSendResponse(requestId, caseId ?? null);
			if (response && response.mcpReadable !== true) {
				throw new Error("这条历史响应未通过 MCP 访问检查");
			}
			return {response: response ? responsePreview(response) : null};
		});
	tool("http.execute", "http_send_saved", "实际发送已保存的 HTTP 请求或用例，记录发送历史。可选择环境，使用请求已有的脚本与断言。",
		z.object({...requestRef, environmentId: identifier.optional()}),
		async ({requestId, caseId, environmentId}, signal) => {
			requireVaultUnlocked();
			const input = inputFromSaved(requestId, caseId, environmentId ?? null);
			if (input.bodyMode === "multipart" && input.formItems?.some((item) =>
				item.kind === "file" && item.enabled !== false && item.key.trim()
			)) throw new Error("该请求需要在 HTTP 客户端界面选择上传文件");
			return {response: responsePreview(await sendHttp({...input, signal, mcp: true, networkAccess}))};
		}, "external");
}
