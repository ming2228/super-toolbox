import {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import * as vaultService from "../utils/vaultService.js";
import {clearVaultSession} from "../utils/vaultSession.js";
import type {IdleUnit} from "../utils/vaultService.js";

function wrap(err: unknown) {
	const e = err as {statusCode?: number; message?: string};
	return Result.error(e.statusCode || 500, e.message || "failed");
}

export async function vaultRoutes(fastify: FastifyInstance) {
	fastify.get("/status", async () => Result.ok(vaultService.getVaultStatus()));

	fastify.post("/set-key", async (request) => {
		try {
			const {key, confirmKey, idleTimeout, idleUnit, hint} = request.body as {
				key: string;
				confirmKey: string;
				idleTimeout: number;
				idleUnit: IdleUnit;
				hint?: string;
			};
			vaultService.setUserKey({key, confirmKey, idleTimeout, idleUnit, hint});
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/verify-key", async (request) => {
		try {
			const {key} = request.body as {key: string};
			vaultService.verifyUserKey(key);
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/unlock", async (request) => {
		try {
			const {key, idleTimeout, idleUnit} = request.body as {
				key: string;
				idleTimeout: number;
				idleUnit: IdleUnit;
			};
			vaultService.unlockUserKey({key, idleTimeout, idleUnit});
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/modify-key", async (request) => {
		try {
			const {oldKey, newKey, confirmNewKey, hint} = request.body as {
				oldKey: string;
				newKey: string;
				confirmNewKey: string;
				hint?: string;
			};
			vaultService.modifyUserKey({oldKey, newKey, confirmNewKey, hint});
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/reset-to-default", async (request) => {
		try {
			const {oldKey} = request.body as {oldKey: string};
			vaultService.resetToDefaultKey({oldKey});
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/wipe-reset", async () => {
		try {
			vaultService.wipeResetAfterFailures();
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.post("/lock", async () => {
		clearVaultSession();
		return Result.ok(null);
	});

	fastify.put("/ciphers/:id", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {plaintext} = request.body as {plaintext: string};
			vaultService.putCipherPlain(id, plaintext);
			return Result.ok(null);
		} catch (e) {
			return wrap(e);
		}
	});

	fastify.get("/ciphers/:id", async (request) => {
		try {
			const {id} = request.params as {id: string};
			return Result.ok({plaintext: vaultService.getCipherPlain(id)});
		} catch (e) {
			return wrap(e);
		}
	});
}
