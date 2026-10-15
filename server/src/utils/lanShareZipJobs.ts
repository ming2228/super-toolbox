import {randomUUID} from "node:crypto";
import fs from "fs";
import os from "os";
import path from "path";
import archiver from "archiver";

export type ZipJobStatus = "pending" | "running" | "ready" | "error";

export interface ZipJobPublic {
	jobId: string;
	status: ZipJobStatus;
	progress: {filesDone: number; bytesWritten: number};
	error?: string;
	filename?: string;
}

interface ZipJob {
	jobId: string;
	projectId?: string;
	status: ZipJobStatus;
	progress: {filesDone: number; bytesWritten: number};
	error?: string;
	filename?: string;
	absZipPath: string;
	absDir: string;
	reuseKey: string;
	createdAt: number;
	readyAt?: number;
	ttlMs: number;
	/** True while `/zip-jobs/:id/file` is streaming; protects against TTL sweep */
	downloading?: boolean;
	/** Optional list of paths to pack (relative to project root); can be files or dirs */
	items?: string[];
}

const DEFAULT_TTL_MS = 30 * 60 * 1000;

const jobsById = new Map<string, ZipJob>();
const jobsByKey = new Map<string, string>();

function normalizeRelPath(relPath: string): string {
	return (relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function toPublic(job: ZipJob): ZipJobPublic {
	const pub: ZipJobPublic = {
		jobId: job.jobId,
		status: job.status,
		progress: {filesDone: job.progress.filesDone, bytesWritten: job.progress.bytesWritten}
	};
	if (job.error !== undefined) pub.error = job.error;
	if (job.filename !== undefined) pub.filename = job.filename;
	return pub;
}

function unlinkQuiet(absPath: string): void {
	try {
		if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
	} catch {
		/* ignore */
	}
}

function removeJob(job: ZipJob): void {
	jobsById.delete(job.jobId);
	if (jobsByKey.get(job.reuseKey) === job.jobId) {
		jobsByKey.delete(job.reuseKey);
	}
	unlinkQuiet(job.absZipPath);
}

function runZip(job: ZipJob): void {
	job.status = "running";
	const baseName = path.basename(job.absDir) || "folder";
	job.filename = `${baseName}.zip`;

	const output = fs.createWriteStream(job.absZipPath);
	const archive = archiver("zip", {zlib: {level: 6}});

	const fail = (err: unknown) => {
		if (!jobsById.has(job.jobId)) {
			unlinkQuiet(job.absZipPath);
			return;
		}
		job.status = "error";
		job.error = err instanceof Error ? err.message : String(err);
		unlinkQuiet(job.absZipPath);
	};

	output.on("error", fail);
	archive.on("error", fail);
	archive.on("progress", (progress) => {
		job.progress.filesDone = progress.entries.processed;
		job.progress.bytesWritten = progress.fs.processedBytes;
	});
	output.on("close", () => {
		if (!jobsById.has(job.jobId)) {
			unlinkQuiet(job.absZipPath);
			return;
		}
		if (job.status === "error") return;
		job.status = "ready";
		job.readyAt = Date.now();
	});

	archive.pipe(output);

	if (job.items && job.items.length > 0) {
		// Pack selected files and directories
		const dirRelPath = normalizeRelPath(job.reuseKey.split("\0")[1] || "");
		const normalizedDirRel = normalizeRelPath(dirRelPath);
		for (const itemRel of job.items) {
			const normalizedItemRel = normalizeRelPath(itemRel);

			// Security check: ensure item is within the directory
			if (!normalizedItemRel.startsWith(normalizedDirRel)) {
				console.warn(`Skipping item outside directory: ${itemRel}`);
				continue;
			}

			// Compute relative path from dirRelPath to itemRel
			const relativeToDir = normalizedDirRel
				? normalizedItemRel.substring(normalizedDirRel.length).replace(/^\/+/, "")
				: normalizedItemRel;

			const itemAbsPath = path.join(job.absDir, relativeToDir);

			if (!fs.existsSync(itemAbsPath)) {
				console.warn(`Path not found, skipping: ${itemRel}`);
				continue;
			}

			const stats = fs.statSync(itemAbsPath);
			if (stats.isDirectory()) {
				// Pack entire directory with its relative path inside the zip
				archive.directory(itemAbsPath, relativeToDir);
			} else if (stats.isFile()) {
				archive.file(itemAbsPath, {name: relativeToDir});
			} else {
				console.warn(`Not a file or directory, skipping: ${itemRel}`);
			}
		}
	} else {
		// Pack entire directory (existing behavior)
		archive.directory(job.absDir, false);
	}

	void archive.finalize();
}

export function createOrReuseZipJob(input: {
	projectRoute: string;
	projectId?: string;
	relPath: string;
	absDir: string;
	ttlMs?: number;
	items?: string[];
}): ZipJobPublic {
	const reuseKey = `${input.projectId ?? input.projectRoute}\0${normalizeRelPath(input.relPath)}`;
	const existingId = jobsByKey.get(reuseKey);
	if (existingId) {
		const existing = jobsById.get(existingId);
		if (
			existing &&
			(existing.status === "pending" || existing.status === "running" || existing.status === "ready")
		) {
			return toPublic(existing);
		}
		if (existing) removeJob(existing);
	}

	const jobId = randomUUID();
	const job: ZipJob = {
		jobId,
		projectId: input.projectId,
		status: "pending",
		progress: {filesDone: 0, bytesWritten: 0},
		absZipPath: path.join(os.tmpdir(), `lan-share-zip-${jobId}.zip`),
		absDir: input.absDir,
		reuseKey,
		createdAt: Date.now(),
		ttlMs: input.ttlMs ?? DEFAULT_TTL_MS,
		items: input.items
	};
	jobsById.set(jobId, job);
	jobsByKey.set(reuseKey, jobId);
	runZip(job);
	return toPublic(job);
}

export function getZipJob(jobId: string): ZipJobPublic | null {
	const job = jobsById.get(jobId);
	return job ? toPublic(job) : null;
}

/** 分享任务绑定项目 ID；接收文件的任务不属于分享项目。 */
export function getZipJobProjectId(jobId: string): string | undefined {
	return jobsById.get(jobId)?.projectId;
}

/** Stream path for ready jobs; throws with statusCode if not ready */
export function getZipJobFilePath(jobId: string): {absZipPath: string; filename: string} {
	const job = jobsById.get(jobId);
	if (!job) {
		throw Object.assign(new Error("Zip job not found"), {statusCode: 404});
	}
	if (job.status !== "ready") {
		throw Object.assign(new Error(`Zip job not ready (${job.status})`), {statusCode: 409});
	}
	if (!job.filename || !fs.existsSync(job.absZipPath)) {
		throw Object.assign(new Error("Zip file missing"), {statusCode: 404});
	}
	return {absZipPath: job.absZipPath, filename: job.filename};
}

/** Mark job as in-flight download so TTL sweep will not delete it */
export function markZipJobDownloading(jobId: string): void {
	const job = jobsById.get(jobId);
	if (!job) return;
	job.downloading = true;
}

/** Delete zip + remove job (call after download finishes/aborts) */
export function finalizeZipJobDownload(jobId: string): void {
	const job = jobsById.get(jobId);
	if (!job) return;
	job.downloading = false;
	removeJob(job);
}

/** Test helper / shutdown: clear all jobs and temp files */
export function resetZipJobsForTests(): void {
	for (const job of [...jobsById.values()]) {
		removeJob(job);
	}
	jobsById.clear();
	jobsByKey.clear();
}

export function sweepExpiredZipJobs(now: number = Date.now()): number {
	let removed = 0;
	for (const job of [...jobsById.values()]) {
		if (job.downloading) continue;
		const base = job.readyAt ?? job.createdAt;
		if (now >= base + job.ttlMs) {
			removeJob(job);
			removed++;
		}
	}
	return removed;
}
