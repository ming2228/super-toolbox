import {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import * as store from "../utils/jsonEditStore.js";

function wrap(err: unknown) {
	const e = err as {statusCode?: number; message?: string};
	return Result.error(e.statusCode || 500, e.message || "failed");
}

export async function jsonEditorRoutes(fastify: FastifyInstance) {
	fastify.get("/files", async () => {
		try {
			const files = store.listJsonEditFiles().map((f) => ({
				id: f.id,
				name: f.name,
				update_at: f.updateAt
			}));
			return Result.ok(files);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.get<{Params: {id: string}}>("/files/:id", async (request) => {
		try {
			const f = store.getJsonEditFile(request.params.id);
			return Result.ok({
				id: f.id,
				name: f.name,
				update_at: f.updateAt,
				json_text: f.jsonText
			});
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/files", async (request) => {
		try {
			const body = request.body as {id?: string; name?: string; json_text?: string};
			const f = store.createJsonEditFile({
				id: body.id ?? "",
				name: body.name ?? "",
				jsonText: body.json_text as string
			});
			return Result.ok({
				id: f.id,
				name: f.name,
				update_at: f.updateAt,
				json_text: f.jsonText
			});
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.put<{Params: {id: string}}>("/files/:id", async (request) => {
		try {
			const body = request.body as {name?: string; json_text?: string};
			const f = store.updateJsonEditFile(request.params.id, {
				name: body.name,
				jsonText: body.json_text
			});
			return Result.ok({
				id: f.id,
				name: f.name,
				update_at: f.updateAt,
				json_text: f.jsonText
			});
		} catch (e) {
			return wrap(e);
		}
	});

	// Register clear-all BEFORE /files/:id delete ambiguity is fine in Fastify
	// (different path shapes). Keep DELETE /files for clearAll.
	fastify.delete("/files", async () => {
		try {
			store.clearJsonEditFiles();
			return Result.ok({ok: true});
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.delete<{Params: {id: string}}>("/files/:id", async (request) => {
		try {
			store.deleteJsonEditFile(request.params.id);
			return Result.ok({ok: true});
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.get("/active", async () => {
		try {
			return Result.ok({activeFileId: store.getJsonEditActiveFileId()});
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.put("/active", async (request) => {
		try {
			const body = request.body as {activeFileId?: string | null} | null | undefined;
			if (body == null || !("activeFileId" in body)) {
				return Result.error(400, "activeFileId is required");
			}
			store.setJsonEditActiveFileId(body.activeFileId ?? null);
			return Result.ok({activeFileId: store.getJsonEditActiveFileId()});
		} catch (e) {
			return wrap(e);
		}
	});
}
