import type {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import {
	createGitRepo,
	deleteGitRepo,
	getGitRepo,
	listGitRepos,
	renameGitRepo
} from "../utils/git/repoStore.js";
import {
	readBranches,
	readCommitFiles,
	readFileDiff,
	readLog,
	readOverview,
	commitWorkingChanges,
	readWorkingDiff,
	readWorkingFiles,
	switchBranch
} from "../utils/git/read.js";

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number};
	if (e.statusCode === 404) return Result.error(404, e.message);
	if (e.statusCode === 400) return Result.error(400, e.message);
	return Result.errorMsg(e.message || "操作失败");
}

function fail(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function assertCommitHash(hash: string): void {
	if (!/^[0-9a-f]{7,64}$/i.test(hash)) throw fail(400, "提交哈希不合法");
}

export async function gitRoutes(fastify: FastifyInstance) {
	fastify.get("/repos", async () => {
		try {
			return Result.ok(listGitRepos());
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/repos", async (request) => {
		try {
			const body = request.body as {path: string; name?: string};
			if (typeof body?.path !== "string") throw fail(400, "path 必填");
			return Result.ok(await createGitRepo(body));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/repos/:id/rename", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {name} = request.body as {name: string};
			if (typeof name !== "string") throw fail(400, "name 必填");
			return Result.ok(renameGitRepo(id, name));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/repos/:id/delete", async (request) => {
		try {
			const {id} = request.params as {id: string};
			deleteGitRepo(id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/repos/:id/branches", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const repo = getGitRepo(id);
			return Result.ok(await readBranches(repo.path, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/repos/:id/changes", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const repo = getGitRepo(id);
			return Result.ok(await readWorkingFiles(repo.path, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/repos/:id/changes/diff", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree, path: filePath} = request.query as {worktree?: string; path?: string};
			if (typeof filePath !== "string" || !filePath) throw fail(400, "path 必填");
			const repo = getGitRepo(id);
			const diff = await readWorkingDiff(repo.path, filePath, worktree);
			return Result.ok(diff).setResult(diff);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/repos/:id/commit", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const {title, description} = request.body as {title?: string; description?: string};
			if (typeof title !== "string") throw fail(400, "标题必填");
			if (description !== undefined && typeof description !== "string") throw fail(400, "描述不合法");
			const repo = getGitRepo(id);
			return Result.ok(await commitWorkingChanges(repo.path, title, description ?? "", worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/repos/:id/switch", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree} = request.query as {worktree?: string};
			const {branch} = request.body as {branch?: string};
			if (typeof branch !== "string") throw fail(400, "branch 必填");
			const repo = getGitRepo(id);
			return Result.ok(await switchBranch(repo.path, branch, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/repos/:id/overview", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const repo = getGitRepo(id);
			return Result.ok(await readOverview(repo.path));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/repos/:id/log", async (request) => {
		try {
			const {id} = request.params as {id: string};
			const {worktree, all, skip} = request.query as {
				worktree?: string;
				all?: string;
				skip?: string;
			};
			const repo = getGitRepo(id);
			return Result.ok(await readLog(repo.path, {
				worktreePath: worktree,
				all: all === "1",
				skip: skip === undefined ? 0 : Number(skip)
			}));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/repos/:id/commits/:hash/files", async (request) => {
		try {
			const {id, hash} = request.params as {id: string; hash: string};
			assertCommitHash(hash);
			const {worktree} = request.query as {worktree?: string};
			const repo = getGitRepo(id);
			return Result.ok(await readCommitFiles(repo.path, hash, worktree));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/repos/:id/commits/:hash/diff", async (request) => {
		try {
			const {id, hash} = request.params as {id: string; hash: string};
			assertCommitHash(hash);
			const {worktree, path} = request.query as {worktree?: string; path?: string};
			if (typeof path !== "string" || !path) throw fail(400, "path 必填");
			const repo = getGitRepo(id);
			const diff = await readFileDiff(repo.path, hash, path, worktree);
			return Result.ok(diff).setResult(diff);
		} catch (e) {
			return handleError(e);
		}
	});
}
