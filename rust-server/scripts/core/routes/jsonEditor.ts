import type {Router} from "../router.js";
import {Result} from "../entity/Result.js";
import * as store from "../utils/jsonEditStore.js";

function wrap(err: unknown) {
	const e = err as {statusCode?: number; message?: string};
	return Result.error(e.statusCode || 500, e.message || "failed");
}

function metaDto(f: store.JsonEditMeta) {
	return {id: f.id, name: f.name, update_at: f.updateAt, bytes: f.bytes, large: f.large};
}

function fileDto(f: store.JsonEditFile) {
	return {...metaDto(f), json_text: f.jsonText};
}

type ChunkParams = {id: string; index: string};

export async function jsonEditorRoutes(router: Router) {
	router.get<{Params: ChunkParams}>("/large/:id/chunks/:index", async ({params}) => {
		try {
			return Result.ok(store.readJsonChunk(params.id, params.index));
		} catch (e) {
			return wrap(e);
		}
	});

	router.put<{Params: ChunkParams; Body: {text: string; revision?: number}}>("/large/:id/chunks/:index", async ({params, body}) => {
		try {
			return Result.ok(store.writeJsonChunk(params.id, params.index, body));
		} catch (e) {
			return wrap(e);
		}
	});

	router.post<{Params: {id: string}; Body: store.JsonUpload}>("/large/:id/finish", async ({params, body}) => {
		try {
			return Result.ok(fileDto(store.finishJsonUpload(params.id, body)));
		} catch (e) {
			return wrap(e);
		}
	});

	router.delete<{Params: {id: string}}>("/large/:id", async ({params}) => {
		try {
			store.cancelJsonUpload(params.id);
			return Result.ok({ok: true});
		} catch (e) {
			return wrap(e);
		}
	});

	router.get("/files", async () => {
		try {
			const files = store.listJsonEditFiles().map(metaDto);
			return Result.ok(files);
		} catch (e) {
			return wrap(e);
		}
	});

	router.get<{Params: {id: string}}>("/files/:id", async (request) => {
		try {
			const f = store.getJsonEditFile(request.params.id);
			return Result.ok(fileDto(f));
		} catch (e) {
			return wrap(e);
		}
	});

	router.post("/files", async (request) => {
		try {
			const body = request.body as {id?: string; name?: string; json_text?: string};
			const f = store.createJsonEditFile({
				id: body.id ?? "",
				name: body.name ?? "",
				jsonText: body.json_text as string
			});
			return Result.ok(fileDto(f));
		} catch (e) {
			return wrap(e);
		}
	});

	router.put<{Params: {id: string}}>("/files/:id", async (request) => {
		try {
			const body = request.body as {name?: string; json_text?: string};
			const f = store.updateJsonEditFile(request.params.id, {
				name: body.name,
				jsonText: body.json_text
			});
			return Result.ok(fileDto(f));
		} catch (e) {
			return wrap(e);
		}
	});

	// Register the collection route before the per-file route.
	// (different path shapes). Keep DELETE /files for clearAll.
	router.delete("/files", async () => {
		try {
			store.clearJsonEditFiles();
			return Result.ok({ok: true});
		} catch (e) {
			return wrap(e);
		}
	});

	router.delete<{Params: {id: string}}>("/files/:id", async (request) => {
		try {
			store.deleteJsonEditFile(request.params.id);
			return Result.ok({ok: true});
		} catch (e) {
			return wrap(e);
		}
	});

	router.get("/active", async () => {
		try {
			return Result.ok({activeFileId: store.getJsonEditActiveFileId()});
		} catch (e) {
			return wrap(e);
		}
	});

	router.put("/active", async (request) => {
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
