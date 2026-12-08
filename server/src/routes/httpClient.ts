import type {FastifyInstance, FastifyReply, FastifyRequest} from "fastify";
import {Result} from "../entity/Result.js";
import {httpClientAccessFromRequest} from "../utils/httpClientNetworkAccess.js";
import {
	exportHttpClientZip,
	importFromUrl,
	importHttpClientZip,
	previewFromUrl,
	previewHttpClientZip,
	refreshFromUrl,
	previewSwaggerPrune,
	pruneSwaggerOrphans,
	normalizeSwaggerOrigin,
	type HttpIoPlatform,
	type HttpZipDecision
} from "../utils/httpClientIo.js";
import {inputFromSaved, sendHttp, sendSnapshot, snapshotFromLogOrThrow, type HttpSendInput} from "../utils/httpClientSend.js";
import {
	createCollection,
	getCollection,
	setCollectionSwaggerSourceUrl,
	createEnvironment,
	createFolder,
	createRequest,
	createRequestCase,
	deleteCollection,
	deleteCollectionVar,
	deleteEnvVar,
	deleteFolder,
	deleteRequest,
	deleteRequestCase,
	getActiveEnvironmentId,
	getLatestSendResponse,
	getRequest,
	getRequestCase,
	listCollections,
	listCollectionVars,
	listEnvironments,
	listEnvVarMatrix,
	listEnvVars,
	listFolders,
	listRequestSummaries,
	listSendLogs,
	putCollectionVar,
	putEnvVar,
	renameCollection,
	replaceEnvVarMatrix,
	setActiveEnvironment,
	setCollectionMock,
	setCollectionSwaggerBasicAuth,
	setEnvironmentCookieAuto,
	updateCollection,
	updateFolder,
	updateRequest,
	updateRequestCase,
	type HttpCollectionVarPut,
	type HttpEnvVarPut,
	type HttpKvItem,
	type HttpOp,
	type HttpRequestCaseCreate,
	type HttpRequestCasePatch,
	type HttpRequestCreate,
	type HttpRequestPatch,
	type HttpSendSnapshot
} from "../utils/httpClientStore.js";
import {
	clearCookies,
	createCookie,
	deleteCookie,
	listCookies,
	updateCookie
} from "../utils/httpClientCookie.js";
import {registerHttpClientLoadtestRoutes} from "./httpClientLoadtest.js";
import {registerHttpClientLoopRoutes} from "./httpClientLoop.js";

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number; vaultLocked?: boolean};
	if (e.statusCode === 403 && e.vaultLocked) return Result.vaultLockedError(e.message);
	if (e.statusCode) return Result.error(e.statusCode, e.message);
	return Result.errorMsg(e.message || "操作失败");
}

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function abortSignalFromClient(request: FastifyRequest, reply: FastifyReply): AbortSignal {
	const ac = new AbortController();
	const socket = request.raw.socket;
	if (!socket) return ac.signal;
	const abort = () => {
		if (!ac.signal.aborted) ac.abort();
	};
	// IncomingMessage "close" also fires when the request body is fully read (keep-alive).
	// Abort only when the TCP connection drops before we finish writing the reply.
	socket.once("close", abort);
	reply.raw.once("finish", () => {
		socket.off("close", abort);
	});
	return ac.signal;
}

function decodeZipBase64(base64: unknown): Uint8Array {
	if (typeof base64 !== "string" || !base64) {
		throw httpError(400, "缺少 zip 数据");
	}
	return new Uint8Array(Buffer.from(base64, "base64"));
}

type SendPayload = HttpRequestPatch & HttpRequestCasePatch & {
	id?: string;
	caseId?: string | null;
	environmentId?: string | null;
	collectionId?: string;
};

async function readSendInput(request: FastifyRequest): Promise<{
	payload: SendPayload;
	files?: HttpSendInput["files"];
}> {
	const contentType = String(request.headers["content-type"] ?? "");
	if (contentType.includes("multipart/form-data")) {
		let payloadRaw = "";
		const files: NonNullable<HttpSendInput["files"]> = [];
		for await (const part of request.parts()) {
			if (part.type === "file") {
				if (!part.fieldname.startsWith("__file_")) continue;
				files.push({
					formItemId: part.fieldname.slice("__file_".length),
					filename: part.filename || "file",
					bytes: await part.toBuffer(),
					contentType: part.mimetype || "application/octet-stream"
				});
			} else if (part.fieldname === "payload") {
				payloadRaw = String(part.value ?? "");
			}
		}
		if (!payloadRaw) throw httpError(400, "缺少 payload");
		try {
			return {payload: JSON.parse(payloadRaw) as SendPayload, files};
		} catch {
			throw httpError(400, "payload 不是合法 JSON");
		}
	}
	return {payload: (request.body ?? {}) as SendPayload};
}

export async function httpClientRoutes(fastify: FastifyInstance) {
	fastify.get("/collections", async () => {
		try {
			return Result.ok(listCollections());
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/collections", async (request) => {
		try {
			const {name} = (request.body ?? {}) as {name?: string};
			return Result.ok(createCollection(name ?? ""));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.patch<{Params: {id: string}}>("/collections/:id", async (request) => {
		try {
			const {id} = request.params;
			const body = (request.body ?? {}) as {
				name?: string;
				mockEnabled?: boolean;
				mockPort?: number;
				preOps?: unknown;
				postOps?: unknown;
				headers?: unknown;
				swaggerSourceUrl?: string;
				swaggerBasicUsername?: string;
				swaggerBasicPassword?: string;
			};
			if (body.name !== undefined) renameCollection(id, body.name);
			if (body.mockEnabled !== undefined) {
				await setCollectionMock(id, body.mockEnabled, body.mockPort);
			}
			if (body.preOps !== undefined || body.postOps !== undefined || body.headers !== undefined) {
				updateCollection(id, {
					preOps: body.preOps as HttpOp[] | undefined,
					postOps: body.postOps as HttpOp[] | undefined,
					headers: body.headers as HttpKvItem[] | undefined
				});
			}
			if (body.swaggerSourceUrl !== undefined) {
				const col = getCollection(id);
				if (!col.swaggerSourceUrl) throw httpError(400, "该合集不是 Spring Boot Swagger 导入");
				setCollectionSwaggerSourceUrl(id, normalizeSwaggerOrigin(body.swaggerSourceUrl));
			}
			if (body.swaggerBasicUsername !== undefined || body.swaggerBasicPassword !== undefined) {
				const col = getCollection(id);
				if (!col.swaggerSourceUrl) throw httpError(400, "该合集不是 Spring Boot Swagger 导入");
				setCollectionSwaggerBasicAuth(
					id,
					body.swaggerBasicUsername !== undefined
						? body.swaggerBasicUsername
						: (col.swaggerBasicUsername ?? ""),
					body.swaggerBasicPassword !== undefined
						? body.swaggerBasicPassword
						: (col.swaggerBasicPassword ?? "")
				);
			}
			const col = listCollections().find((c) => c.id === id);
			if (!col) throw httpError(404, "集合不存在");
			return Result.ok(col);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/collections/:id", async (request) => {
		try {
			await deleteCollection(request.params.id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/collections/:id/refreshSwagger", async (request) => {
		try {
			await refreshFromUrl(request.params.id, httpClientAccessFromRequest(request));
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/collections/:id/swaggerOrphans", async (request) => {
		try {
			return Result.ok(await previewSwaggerPrune(request.params.id, httpClientAccessFromRequest(request)));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/collections/:id/pruneSwagger", async (request) => {
		try {
			return Result.ok(await pruneSwaggerOrphans(request.params.id, httpClientAccessFromRequest(request)));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/collections/:id/tree", async (request) => {
		try {
			const folders = listFolders(request.params.id);
			const requests = listRequestSummaries(request.params.id);
			return Result.ok({folders, requests});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/folders", async (request) => {
		try {
			const body = (request.body ?? {}) as {
				collectionId?: string;
				parentId?: string | null;
				name?: string;
			};
			return Result.ok(
				createFolder({
					collectionId: body.collectionId ?? "",
					parentId: body.parentId ?? null,
					name: body.name ?? ""
				})
			);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.patch<{Params: {id: string}}>("/folders/:id", async (request) => {
		try {
			const body = (request.body ?? {}) as {
				preOps?: HttpOp[];
				postOps?: HttpOp[];
				headers?: HttpKvItem[];
				skipInheritPre?: string[];
				skipInheritPost?: string[];
				skipInheritHeaders?: string[];
			};
			return Result.ok(updateFolder(request.params.id, body));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/folders/:id", async (request) => {
		try {
			deleteFolder(request.params.id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/requests", async (request) => {
		try {
			const body = (request.body ?? {}) as HttpRequestCreate;
			return Result.ok(createRequest(body));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/requests/:id", async (request) => {
		try {
			return Result.ok(getRequest(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/requests/:id", async (request) => {
		try {
			return Result.ok(updateRequest(request.params.id, (request.body ?? {}) as HttpRequestPatch));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/requests/:id", async (request) => {
		try {
			deleteRequest(request.params.id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/requests/:id/cases", async (request) => {
		try {
			const body = (request.body ?? {}) as Omit<HttpRequestCaseCreate, "requestId">;
			return Result.ok(createRequestCase({...body, requestId: request.params.id, name: body.name ?? ""}));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/cases/:id", async (request) => {
		try {
			return Result.ok(getRequestCase(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/cases/:id", async (request) => {
		try {
			return Result.ok(
				updateRequestCase(request.params.id, (request.body ?? {}) as HttpRequestCasePatch)
			);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/cases/:id", async (request) => {
		try {
			deleteRequestCase(request.params.id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/environments", async () => {
		try {
			return Result.ok({
				environments: listEnvironments(),
				activeId: getActiveEnvironmentId()
			});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/environments", async (request) => {
		try {
			const {name, vars} = (request.body ?? {}) as {
				name?: string;
				vars?: {key?: string; value?: string}[];
			};
			const initial = Array.isArray(vars)
				? vars
						.filter((v) => String(v.key ?? "").trim())
						.map((v) => ({key: String(v.key), value: v.value ?? ""}))
				: undefined;
			return Result.ok(createEnvironment(name ?? "", initial));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/envVarMatrix", async () => {
		try {
			return Result.ok(listEnvVarMatrix());
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.put("/envVarMatrix", async (request) => {
		try {
			const {rows} = (request.body ?? {}) as {
				rows?: {key?: string; defaultValue?: string; values?: Record<string, string>}[];
			};
			if (!Array.isArray(rows)) throw httpError(400, "变量必须是数组");
			return Result.ok(
				replaceEnvVarMatrix(
					rows.map((row) => ({
						key: row.key ?? "",
						defaultValue: row.defaultValue ?? "",
						values: row.values ?? {}
					}))
				)
			);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.put("/environments/active", async (request) => {
		try {
			const {id} = (request.body ?? {}) as {id?: string | null};
			setActiveEnvironment(id ?? null);
			return Result.ok({activeId: getActiveEnvironmentId()});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/environments/:id/vars", async (request) => {
		try {
			return Result.ok(listEnvVars(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/environments/:id/vars", async (request) => {
		try {
			const items = request.body as {key?: string; value?: string; isSecret?: boolean}[] | null;
			if (!Array.isArray(items)) throw httpError(400, "变量必须是数组");
			for (const item of items) {
				putEnvVar({
					environmentId: request.params.id,
					key: item.key ?? "",
					value: item.value ?? ""
				} satisfies HttpEnvVarPut);
			}
			return Result.ok(listEnvVars(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.delete<{Params: {id: string; key: string}}>("/environments/:id/vars/:key", async (request) => {
		try {
			deleteEnvVar(request.params.id, request.params.key);
			return Result.ok(listEnvVars(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.patch<{Params: {id: string}}>("/environments/:id", async (request) => {
		try {
			const {cookieAuto} = (request.body ?? {}) as {cookieAuto?: boolean};
			if (cookieAuto !== undefined) {
				return Result.ok(setEnvironmentCookieAuto(request.params.id, cookieAuto));
			}
			throw httpError(400, "缺少 cookieAuto");
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/environments/:id/cookies", async (request) => {
		try {
			const env = listEnvironments().find((e) => e.id === request.params.id);
			if (!env) throw httpError(404, "环境不存在");
			return Result.ok({cookieAuto: env.cookieAuto, cookies: listCookies(request.params.id)});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post<{Params: {id: string}}>("/environments/:id/cookies", async (request) => {
		try {
			const body = (request.body ?? {}) as {
				name?: string;
				value?: string;
				domain?: string;
				path?: string;
			};
			return Result.ok(
				createCookie(request.params.id, {
					name: body.name ?? "",
					value: body.value ?? "",
					domain: body.domain ?? "",
					path: body.path ?? ""
				})
			);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.put<{Params: {id: string; cookieId: string}}>(
		"/environments/:id/cookies/:cookieId",
		async (request) => {
			try {
				const env = listEnvironments().find((e) => e.id === request.params.id);
				if (!env) throw httpError(404, "环境不存在");
				const owned = listCookies(request.params.id).some((c) => c.id === request.params.cookieId);
				if (!owned) throw httpError(404, "Cookie 不存在");
				const body = (request.body ?? {}) as {
					name?: string;
					value?: string;
					domain?: string;
					path?: string;
				};
				return Result.ok(
					updateCookie(request.params.cookieId, {
						name: body.name ?? "",
						value: body.value ?? "",
						domain: body.domain ?? "",
						path: body.path ?? ""
					})
				);
			} catch (e) {
				return handleError(e);
			}
		}
	);

	fastify.delete<{Params: {id: string; cookieId: string}}>(
		"/environments/:id/cookies/:cookieId",
		async (request) => {
			try {
				const env = listEnvironments().find((e) => e.id === request.params.id);
				if (!env) throw httpError(404, "环境不存在");
				deleteCookie(request.params.id, request.params.cookieId);
				return Result.ok(null);
			} catch (e) {
				return handleError(e);
			}
		}
	);

	fastify.patch<{Params: {id: string}}>("/environments/:id/cookies", async (request) => {
		try {
			const env = listEnvironments().find((e) => e.id === request.params.id);
			if (!env) throw httpError(404, "环境不存在");
			const body = (request.body ?? {}) as {clear?: boolean; cookieAuto?: boolean};
			if (body.cookieAuto !== undefined) {
				setEnvironmentCookieAuto(request.params.id, body.cookieAuto);
			}
			if (body.clear) {
				clearCookies(request.params.id);
			}
			const updated = listEnvironments().find((e) => e.id === request.params.id)!;
			return Result.ok({cookieAuto: updated.cookieAuto});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/collections/:id/vars", async (request) => {
		try {
			return Result.ok(listCollectionVars(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/collections/:id/vars", async (request) => {
		try {
			const items = request.body as {key?: string; value?: string; isSecret?: boolean}[] | null;
			if (!Array.isArray(items)) throw httpError(400, "变量必须是数组");
			for (const item of items) {
				putCollectionVar({
					collectionId: request.params.id,
					key: item.key ?? "",
					value: item.value ?? ""
				} satisfies HttpCollectionVarPut);
			}
			return Result.ok(listCollectionVars(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.delete<{Params: {id: string; key: string}}>("/collections/:id/vars/:key", async (request) => {
		try {
			deleteCollectionVar(request.params.id, request.params.key);
			return Result.ok(listCollectionVars(request.params.id));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/send", async (request, reply) => {
		try {
			const {payload, files} = await readSendInput(request);
			const {id, caseId, environmentId, collectionId: _collectionId, ...patch} = payload;
			const signal = abortSignalFromClient(request, reply);
			const networkAccess = httpClientAccessFromRequest(request);
			if (caseId) {
				const savedCase = updateRequestCase(caseId, patch);
				const req = getRequest(savedCase.requestId);
				if (id && id !== req.id) throw httpError(400, "用例不属于该请求");
				const result = await sendHttp({
					...inputFromSaved(req.id, savedCase.id, environmentId ?? null),
					files,
					signal,
					networkAccess
				});
				return Result.ok(result);
			}
			if (!id) throw httpError(400, "缺少请求 id");
			const saved = updateRequest(id, patch);
			const result = await sendHttp({
				...inputFromSaved(saved.id, null, environmentId ?? null),
				files,
				signal,
				networkAccess
			});
			return Result.ok(result);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/sendSnapshot", async (request, reply) => {
		try {
			const body = (request.body ?? {}) as {
				snapshot?: HttpSendSnapshot | null;
				environmentId?: string | null;
			};
			const snap = snapshotFromLogOrThrow(body.snapshot ?? null);
			const result = await sendSnapshot(snap, body.environmentId ?? null,
				abortSignalFromClient(request, reply), httpClientAccessFromRequest(request));
			return Result.ok(result);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/export", async (request) => {
		try {
			const body = (request.body ?? {}) as {
				collectionIds?: string[];
				environmentIds?: string[];
				password?: string;
				confirmPassword?: string;
				platform?: HttpIoPlatform;
			};
			const password = body.password ?? "";
			if (body.confirmPassword !== undefined && password !== body.confirmPassword) {
				throw httpError(400, "两次密码不一致");
			}
			const bytes = await exportHttpClientZip({
				collectionIds: body.collectionIds ?? [],
				environmentIds: body.environmentIds ?? [],
				password,
				platform: body.platform
			});
			return Result.ok({base64: Buffer.from(bytes).toString("base64")});
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/import/preview", async (request) => {
		try {
			const {base64, password, platform} = (request.body ?? {}) as {
				base64?: string;
				password?: string;
				platform?: HttpIoPlatform;
			};
			return Result.ok(
				await previewHttpClientZip(decodeZipBase64(base64), password ?? "", platform)
			);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/import/commit", async (request) => {
		try {
			const {base64, password, decisions, platform} = (request.body ?? {}) as {
				base64?: string;
				password?: string;
				decisions?: HttpZipDecision[];
				platform?: HttpIoPlatform;
			};
			await importHttpClientZip(
				decodeZipBase64(base64),
				password ?? "",
				decisions ?? [],
				platform
			);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/import/fromUrl/preview", async (request) => {
		try {
			const {url, username, password} = (request.body ?? {}) as {
				url?: string;
				username?: string;
				password?: string;
			};
			return Result.ok(await previewFromUrl(String(url ?? ""), {username, password}, httpClientAccessFromRequest(request)));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/import/fromUrl/commit", async (request) => {
		try {
			const {url, username, password, decisions} = (request.body ?? {}) as {
				url?: string;
				username?: string;
				password?: string;
				decisions?: HttpZipDecision[];
			};
			await importFromUrl(String(url ?? ""), decisions ?? [], {username, password}, httpClientAccessFromRequest(request));
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/logs", async () => {
		try {
			return Result.ok(listSendLogs());
		} catch (e) {
			return handleError(e);
		}
	});
	fastify.get<{Querystring: {requestId?: string; caseId?: string}}>("/logs/latest", async (request) => {
		try {
			const {requestId, caseId} = request.query;
			if (typeof requestId !== "string" || !requestId.trim()) throw httpError(400, "缺少请求 id");
			if (caseId !== undefined && (typeof caseId !== "string" || !caseId.trim())) throw httpError(400, "用例 id 无效");
			return Result.ok(getLatestSendResponse(requestId, caseId ?? null));
		} catch (e) {
			return handleError(e);
		}
	});

	await registerHttpClientLoadtestRoutes(fastify);
	await registerHttpClientLoopRoutes(fastify);
}
