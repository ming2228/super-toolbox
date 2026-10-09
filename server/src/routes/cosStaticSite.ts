import type {FastifyInstance} from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {pipeline} from "node:stream/promises";
import type COS from "cos-nodejs-sdk-v5";
import {Result} from "../entity/Result.js";
import {getCosClient} from "../utils/cosClient.js";
import {normalizeStaticSitePlan, type StaticSitePlan} from "../shared/cosStaticSite.js";
import {deployStaticSite, type StagedSiteFile, type StaticSiteStorage} from "../utils/cosStaticSite.js";

const SDK_HEADERS: Record<string, string> = {
	"Content-Type": "ContentType", "Cache-Control": "CacheControl", "Content-Disposition": "ContentDisposition",
	"Content-Encoding": "ContentEncoding", Expires: "Expires"
};

function cosStorage(plan: StaticSitePlan): StaticSiteStorage {
	const cos = getCosClient(plan.connectionId);
	return createCosStaticSiteStorage(cos, plan);
}

export function createCosStaticSiteStorage(cos: COS, plan: Pick<StaticSitePlan, "Bucket" | "Region">): StaticSiteStorage {
	const scope = {Bucket: plan.Bucket, Region: plan.Region};
	return {
		async list(Prefix, Marker) {
			const data = await cos.getBucket({...scope, Prefix, Marker, MaxKeys: 1000});
			const nextMarker = data.IsTruncated === "true" ? data.NextMarker : undefined;
			if (data.IsTruncated === "true" && !nextMarker) throw new Error("读取旧文件失败：缺少分页标记");
			return {keys: (data.Contents || []).map(item => item.Key), nextMarker};
		},
		async upload(file, Key, headers, signal) {
			if (signal?.aborted) throw new Error("上传已取消");
			// The route caps each file at 1 GB. A streamed PUT preserves the SDK's automatic MIME inference.
			const size = (await fs.promises.stat(file.filePath)).size;
			const body = fs.createReadStream(file.filePath);
			const params: COS.PutObjectParams = {...scope, Key, Body: body, ContentLength: size};
			for (const [name, value] of Object.entries(headers)) (params as unknown as Record<string, unknown>)[SDK_HEADERS[name] || name] = value;
			await new Promise<void>((resolve, reject) => {
				let taskId: COS.TaskId | undefined;
				const cancel = () => {
					signal?.removeEventListener("abort", cancel);
					if (taskId) cos.cancelTask(taskId);
					body.destroy();
					reject(new Error("上传已取消"));
				};
				params.onTaskReady = id => {taskId = id;};
				signal?.addEventListener("abort", cancel, {once: true});
				cos.putObject(params, err => {
					signal?.removeEventListener("abort", cancel);
					body.destroy();
					if (err) reject(err); else resolve();
				});
				if (signal?.aborted) cancel();
			});
		},
		async remove(keys) {
			const data = await cos.deleteMultipleObject({...scope, Objects: keys.map(Key => ({Key})), Quiet: false});
			const errors = new Map((data.Error || []).map(item => [item.Key, item.Message || item.Code || "删除失败"]));
			const deleted = new Set((data.Deleted || []).map(item => item.Key));
			return keys.filter(key => !deleted.has(key)).map(key => ({key, message: errors.get(key) || "COS 未确认删除成功"}));
		}
	};
}

export async function cosStaticSiteRoutes(fastify: FastifyInstance, options: {
	createStorage?: (plan: StaticSitePlan) => StaticSiteStorage;
}) {
	const active: StaticSitePlan[] = [];
	fastify.post("/upload", async (request, reply) => {
		const controller = new AbortController();
		const disconnected = () => {if (!reply.raw.writableFinished) controller.abort();};
		reply.raw.on("close", disconnected);
		let dir: string | undefined;
		let plan: StaticSitePlan | undefined;
		let storage: StaticSiteStorage | undefined;
		let locked = false;
		const files: StagedSiteFile[] = [];
		const seen = new Set<number>();
		const boundary = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(request.headers["content-type"] || "");
		const ending = Buffer.from(`\r\n--${boundary?.[1] || boundary?.[2] || ""}--`);
		let tail = Buffer.alloc(0);
		let complete = false;
		const receive = (chunk: Buffer) => {
			const combined = Buffer.concat([tail, chunk]);
			if (combined.includes(ending)) complete = true;
			tail = combined.subarray(Math.max(0, combined.length - ending.length));
		};
		const ended = () => {
			// Fastify's multipart parser can swallow its unexpected-end error and leave a file stream open.
			if (boundary && !complete) controller.abort(Object.assign(new Error("上传数据不完整，请重新上传"), {statusCode: 400}));
		};
		const aborted = new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {once: true}));
		// Keep aborts observed even while handling a part instead of awaiting the parser.
		void aborted.catch(() => {});
		try {
			dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "cos-static-site-"));
			request.raw.on("data", receive);
			request.raw.on("end", ended);
			const parts = request.parts({limits: {files: 10000, fields: 1, parts: 10001}});
			while (true) {
				const current = await Promise.race([parts.next(), aborted]);
				if (current.done) break;
				const part = current.value;
				if (part.type === "field") {
					if (part.fieldname !== "manifest" || plan || part.valueTruncated) throw Object.assign(new Error("上传清单无效"), {statusCode: 400});
					plan = normalizeStaticSitePlan(JSON.parse(String(part.value)));
					if (active.some(p => p.Bucket === plan!.Bucket && p.Region === plan!.Region
						&& (p.Prefix.startsWith(plan!.Prefix) || plan!.Prefix.startsWith(p.Prefix)))) {
						throw Object.assign(new Error("这个目录正在上传网站，请完成后再试"), {statusCode: 409});
					}
					storage = (options.createStorage || cosStorage)(plan);
					active.push(plan);
					locked = true;
				} else {
					if (!plan || !dir) throw Object.assign(new Error("请先提交上传清单"), {statusCode: 400});
					const match = /^file-(\d+)$/.exec(part.fieldname);
					const index = match ? Number(match[1]) : -1;
					const entry = plan.files[index];
					if (!entry || seen.has(index)) throw Object.assign(new Error("网站文件清单不匹配"), {statusCode: 400});
					seen.add(index);
					// Preserve the extension so the SDK can infer Content-Type from its file stream.
					const filePath = path.join(dir, `${index}${path.extname(entry.path)}`);
					await pipeline(part.file, fs.createWriteStream(filePath), {signal: controller.signal});
					if (part.file.truncated || (await fs.promises.stat(filePath)).size !== entry.size) {
						throw Object.assign(new Error(`文件未完整接收：${entry.path}`), {statusCode: 400});
					}
					files.push({path: entry.path, filePath});
				}
			}
			if (!plan || !storage) throw Object.assign(new Error("缺少网站上传清单"), {statusCode: 400});
			const result = await deployStaticSite({plan, files, storage, signal: controller.signal});
			return Result.ok(result);
		} catch (error) {
			const err = (controller.signal.aborted ? controller.signal.reason : error) as Error & {statusCode?: number; vaultLocked?: boolean};
			if (err.vaultLocked) return Result.vaultLockedError(err.message);
			return Result.error(error instanceof SyntaxError ? 400 : err.statusCode || 500, err.message || "网站上传失败");
		} finally {
			request.raw.off("data", receive);
			request.raw.off("end", ended);
			reply.raw.off("close", disconnected);
			if (locked && plan) active.splice(active.indexOf(plan), 1);
			if (dir) await fs.promises.rm(dir, {recursive: true, force: true});
		}
	});
}
