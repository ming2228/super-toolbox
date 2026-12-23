import {randomUUID} from "../../storage/native.js";
import type {
	MigrateJob,
	MigrateJobPublic,
	MigrateLogEntry,
	MigrateLogLevel
} from "../types/dbMigrate.js";

export const MAX_LOGS = 5000;

const jobs = new Map<string, MigrateJob>();
let logSeq = 0;

export function resetStoreForTests() {
	jobs.clear();
	logSeq = 0;
}

function requireJob(id: string): MigrateJob {
	const job = jobs.get(id);
	if (!job) throw Object.assign(new Error("任务不存在"), {statusCode: 404});
	return job;
}

export function createJob(): MigrateJob {
	const job: MigrateJob = {
		id: randomUUID(),
		status: "pending",
		phase: "pending",
		progress: {done: 0, total: 0},
		counts: {success: 0, skip: 0, fail: 0},
		logs: [],
		createdAt: Date.now(),
		finishedAt: null,
		error: null,
		cancelRequested: false
	};
	jobs.set(job.id, job);
	return job;
}

/** Sync single-runner acquire: creates job already `running`, or null if slot taken. */
export function tryBeginJob(): MigrateJob | null {
	if (hasRunningJob()) return null;
	const job = createJob();
	job.status = "running";
	return job;
}

export function getJob(id: string): MigrateJob | undefined {
	return jobs.get(id);
}

export function getPublicJob(id: string, after = -1): MigrateJobPublic | undefined {
	const job = jobs.get(id);
	if (!job) return undefined;
	const logs = job.logs.filter((l) => l.index > after);
	const {cancelRequested: _, ...rest} = job;
	return {...rest, logs};
}

export function hasRunningJob(): boolean {
	return [...jobs.values()].some((j) => j.status === "pending" || j.status === "running");
}

export function appendLog(id: string, level: MigrateLogLevel, message: string) {
	const job = requireJob(id);
	const entry: MigrateLogEntry = {index: ++logSeq, ts: Date.now(), level, message};
	job.logs.push(entry);
	if (job.logs.length > MAX_LOGS) {
		job.logs.splice(0, job.logs.length - MAX_LOGS);
		job.logs[0] = {
			index: ++logSeq,
			ts: Date.now(),
			level: "warn",
			message: "日志已截断（仅保留最近记录）"
		};
	}
}

export function setPhase(id: string, phase: string) {
	requireJob(id).phase = phase;
}

export function setProgress(id: string, done: number, total: number) {
	requireJob(id).progress = {done, total};
}

export function bumpCount(id: string, key: "success" | "skip" | "fail") {
	requireJob(id).counts[key] += 1;
}

export function requestCancel(id: string): boolean {
	const job = jobs.get(id);
	if (!job) return false;
	job.cancelRequested = true;
	return true;
}

export function isCancelRequested(id: string): boolean {
	return jobs.get(id)?.cancelRequested === true;
}

/** Idempotent: safe if job is already running. */
export function markRunning(id: string) {
	const job = requireJob(id);
	job.status = "running";
}

export function markCompleted(id: string) {
	const job = requireJob(id);
	job.status = "completed";
	job.finishedAt = Date.now();
}

export function markFailed(id: string, error: string) {
	const job = requireJob(id);
	job.status = "failed";
	job.error = error;
	job.finishedAt = Date.now();
}

export function markCancelled(id: string) {
	const job = requireJob(id);
	job.status = "cancelled";
	job.finishedAt = Date.now();
}
