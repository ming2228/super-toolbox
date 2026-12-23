import {nextSnowflakeId} from "./snowflake.js";
import {isAuthTokenReference, readStoredHttpAuth, storedAuthJson} from "./httpClientAuth.js";
import {getVaultDb, unixNow} from "./vaultDb.js";
import type {
	HttpAssertion,
	HttpAuthMode,
	HttpBodyMode,
	HttpFormItem,
	HttpKvItem
} from "./httpClientTypes.js";
import type {
	LoadtestLocalOp,
	LoadtestPreRunEntry,
	LoadtestReportStatus,
	LoadtestStepKind
} from "./httpClientLoadtestTypes.js";
import type {
	HttpLoadtest,
	HttpLoadtestPatch,
	HttpLoadtestReport,
	HttpLoadtestStep
} from "./httpClientLoadtestTypes.js";

export type {
	HttpLoadtest,
	HttpLoadtestPatch,
	HttpLoadtestReport,
	HttpLoadtestStep,
	LoadtestFrequency,
	LoadtestLocalOp,
	LoadtestPreRunEntry,
	LoadtestReportStatus,
	LoadtestStepKind
} from "./httpClientLoadtestTypes.js";

const NAME_MAX = 255;
const DEFAULT_BASE_NAME = "压测配置";
const DEFAULT_VU_TARGET = 10;
const DEFAULT_RAMP_SECONDS = 0;
const DEFAULT_DURATION_SECONDS = 30;

type LoadtestRow = {
	id: string;
	name: string;
	sort_order: number;
	update_at: number;
	vu_target: number;
	ramp_seconds: number;
	duration_seconds: number | null;
	max_requests: number | null;
};

type StepRow = {
	id: string;
	loadtest_id: string;
	sort_order: number;
	kind: string;
	request_id: string | null;
	case_id: string | null;
	name: string;
	method: string;
	url: string;
	path_json: string;
	query_json: string;
	headers_json: string;
	form_items_json: string;
	body_mode: string;
	body_text: string;
	auth_mode: string;
	auth_json: string;
	timeout_ms: number;
	pre_ops_json: string;
	assertions_json: string;
	pre_run_json: string;
	post_ops_json: string;
	post_run_json: string;
};

type ReportRow = {
	id: string;
	loadtest_id: string;
	created_at: number;
	finished_at: number;
	status: string;
	environment_name: string | null;
	config_snapshot_json: string;
	summary_json: string;
	series_json: string;
	samples_json: string;
};

function httpError(statusCode: number, message: string): Error {
	return Object.assign(new Error(message), {statusCode});
}

function parseJson<T>(raw: string | null, fallback: T): T {
	if (raw == null || raw === "") return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

export function normalizeStop(n: number | null | undefined): number | null {
	if (n == null) return null;
	if (!Number.isFinite(n) || n <= 0) return null;
	return Math.trunc(n);
}

function normalizeName(name: string): string {
	const n = name.trim();
	if (!n) throw httpError(400, "名称不能为空");
	if (n.length > NAME_MAX) throw httpError(400, "名称过长");
	return n;
}

function assertIntegerField(value: number, fieldLabel: string): number {
	if (!Number.isFinite(value) || !Number.isInteger(value)) {
		throw httpError(400, `${fieldLabel}必须为整数`);
	}
	return value;
}

function assertVuTarget(value: number): number {
	const v = assertIntegerField(value, "并发");
	if (v < 1) throw httpError(400, "并发必须大于 0");
	return v;
}

function assertRampSeconds(value: number): number {
	const v = assertIntegerField(value, "爬坡时间");
	if (v < 0) throw httpError(400, "爬坡时间不能为负数");
	return v;
}

function allocateDefaultName(): string {
	const db = getVaultDb();
	const rows = db.prepare(`SELECT name FROM http_loadtest`).all() as {name: string}[];
	const names = new Set(rows.map((r) => r.name));
	if (!names.has(DEFAULT_BASE_NAME)) return DEFAULT_BASE_NAME;
	for (let i = 2; ; i++) {
		const candidate = `${DEFAULT_BASE_NAME} ${i}`;
		if (!names.has(candidate)) return candidate;
	}
}

function loadtestRowToPublic(row: LoadtestRow, steps: HttpLoadtestStep[]): HttpLoadtest {
	return {
		id: row.id,
		name: row.name,
		sortOrder: row.sort_order,
		updateAt: row.update_at,
		vuTarget: row.vu_target,
		rampSeconds: row.ramp_seconds,
		durationSeconds: row.duration_seconds,
		maxRequests: row.max_requests,
		steps
	};
}

function stepRowToPublic(row: StepRow): HttpLoadtestStep {
	return {
		id: row.id,
		loadtestId: row.loadtest_id,
		sortOrder: row.sort_order,
		kind: row.kind as LoadtestStepKind,
		requestId: row.request_id,
		caseId: row.case_id,
		name: row.name,
		method: row.method,
		url: row.url,
		path: parseJson<HttpKvItem[]>(row.path_json, []),
		query: parseJson<HttpKvItem[]>(row.query_json, []),
		headers: parseJson<HttpKvItem[]>(row.headers_json, []),
		formItems: parseJson<HttpFormItem[]>(row.form_items_json, []),
		bodyMode: row.body_mode as HttpBodyMode,
		bodyText: row.body_text,
		authMode: row.auth_mode as HttpAuthMode,
		auth: readStoredHttpAuth(row.auth_json),
		timeoutMs: row.timeout_ms,
		preOps: parseJson<LoadtestLocalOp[]>(row.pre_ops_json, []),
		assertions: parseJson<HttpAssertion[]>(row.assertions_json, []),
		preRun: parseJson<LoadtestPreRunEntry[]>(row.pre_run_json, []),
		postOps: parseJson<LoadtestLocalOp[]>(row.post_ops_json, []),
		postRun: parseJson<LoadtestPreRunEntry[]>(row.post_run_json, [])
	};
}

function reportRowToPublic(row: ReportRow): HttpLoadtestReport {
	return {
		id: row.id,
		loadtestId: row.loadtest_id,
		createdAt: row.created_at,
		finishedAt: row.finished_at,
		status: row.status as LoadtestReportStatus,
		environmentName: row.environment_name,
		configSnapshot: parseJson(row.config_snapshot_json, null),
		summary: parseJson(row.summary_json, null),
		series: parseJson(row.series_json, null),
		samples: parseJson(row.samples_json, null)
	};
}

function fetchSteps(loadtestId: string): HttpLoadtestStep[] {
	const rows = getVaultDb()
		.prepare(
			`SELECT * FROM http_loadtest_step WHERE loadtest_id = ? ORDER BY sort_order, id`
		)
		.all(loadtestId) as StepRow[];
	return rows.map(stepRowToPublic);
}

function getLoadtestRow(id: string): LoadtestRow | null {
	return (
		(getVaultDb()
			.prepare(
				`SELECT id, name, sort_order, update_at, vu_target, ramp_seconds, duration_seconds, max_requests FROM http_loadtest WHERE id = ?`
			)
			.get(id) as LoadtestRow | undefined) ?? null
	);
}

function insertStep(loadtestId: string, step: Partial<HttpLoadtestStep> & {kind: LoadtestStepKind; sortOrder: number}): void {
	const id = step.id?.trim() || nextSnowflakeId();
	getVaultDb()
		.prepare(
			`INSERT INTO http_loadtest_step (
				id, loadtest_id, sort_order, kind, request_id, case_id,
				name, method, url, path_json, query_json, headers_json, form_items_json,
				body_mode, body_text, auth_mode, auth_json, timeout_ms,
				pre_ops_json, assertions_json, pre_run_json, post_ops_json, post_run_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			loadtestId,
			step.sortOrder,
			step.kind,
			step.requestId ?? null,
			step.caseId ?? null,
			step.name ?? "",
			step.method ?? "GET",
			step.url ?? "",
			JSON.stringify(step.path ?? []),
			JSON.stringify(step.query ?? []),
			JSON.stringify(step.headers ?? []),
			JSON.stringify(step.formItems ?? []),
			step.bodyMode ?? "none",
			step.bodyText ?? "",
			step.authMode ?? "none",
			storedAuthJson(step.auth ?? {}),
			step.timeoutMs ?? 30000,
			JSON.stringify(step.preOps ?? []),
			JSON.stringify(step.assertions ?? []),
			JSON.stringify(step.preRun ?? []),
			JSON.stringify(step.postOps ?? []),
			JSON.stringify(step.postRun ?? [])
		);
}

export function listLoadtests(): HttpLoadtest[] {
	const rows = getVaultDb()
		.prepare(
			`SELECT id, name, sort_order, update_at, vu_target, ramp_seconds, duration_seconds, max_requests FROM http_loadtest ORDER BY sort_order, name`
		)
		.all() as LoadtestRow[];
	return rows.map((row) => loadtestRowToPublic(row, fetchSteps(row.id)));
}

export function getLoadtest(id: string): HttpLoadtest {
	const row = getLoadtestRow(id);
	if (!row) throw httpError(404, "压测配置不存在");
	return loadtestRowToPublic(row, fetchSteps(id));
}

export function createLoadtest(input?: {name?: string}): HttpLoadtest {
	const db = getVaultDb();
	const maxRow = db.prepare(`SELECT MAX(sort_order) AS m FROM http_loadtest`).get() as {
		m: number | null;
	};
	const sortOrder = (maxRow.m ?? -1) + 1;
	const name =
		input?.name !== undefined ? normalizeName(input.name) : allocateDefaultName();
	const id = nextSnowflakeId();
	const now = unixNow();
	db.prepare(
		`INSERT INTO http_loadtest (id, name, sort_order, update_at, vu_target, ramp_seconds, duration_seconds, max_requests)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
	).run(
		id,
		name,
		sortOrder,
		now,
		DEFAULT_VU_TARGET,
		DEFAULT_RAMP_SECONDS,
		DEFAULT_DURATION_SECONDS,
		null
	);
	return getLoadtest(id);
}

export function updateLoadtest(id: string, patch: HttpLoadtestPatch): HttpLoadtest {
	const row = getLoadtestRow(id);
	if (!row) throw httpError(404, "压测配置不存在");

	let name = row.name;
	if (patch.name !== undefined) name = normalizeName(patch.name);

	let vuTarget = row.vu_target;
	if (patch.vuTarget !== undefined) vuTarget = assertVuTarget(patch.vuTarget);

	let rampSeconds = row.ramp_seconds;
	if (patch.rampSeconds !== undefined) rampSeconds = assertRampSeconds(patch.rampSeconds);

	let durationSeconds = row.duration_seconds;
	if (patch.durationSeconds !== undefined) {
		durationSeconds = normalizeStop(patch.durationSeconds);
	}

	let maxRequests = row.max_requests;
	if (patch.maxRequests !== undefined) {
		maxRequests = normalizeStop(patch.maxRequests);
	}

	const now = unixNow();
	const db = getVaultDb();
	const applyUpdate = () => {
		db.prepare(
			`UPDATE http_loadtest SET name = ?, update_at = ?, vu_target = ?, ramp_seconds = ?, duration_seconds = ?, max_requests = ? WHERE id = ?`
		).run(name, now, vuTarget, rampSeconds, durationSeconds, maxRequests, id);

		if (patch.steps !== undefined) {
			db.prepare(`DELETE FROM http_loadtest_step WHERE loadtest_id = ?`).run(id);
			for (const step of patch.steps) {
				insertStep(id, step);
			}
		}
	};
	if (db.inTransaction) applyUpdate();
	else db.transaction(applyUpdate)();

	return getLoadtest(id);
}

export function deleteLoadtest(id: string): void {
	const db = getVaultDb();
	const row = getLoadtestRow(id);
	if (!row) throw httpError(404, "压测配置不存在");
	const applyDelete = () => {
		db.prepare(`DELETE FROM http_loadtest_report WHERE loadtest_id = ?`).run(id);
		db.prepare(`DELETE FROM http_loadtest_step WHERE loadtest_id = ?`).run(id);
		db.prepare(`DELETE FROM http_loadtest WHERE id = ?`).run(id);
	};
	if (db.inTransaction) applyDelete();
	else db.transaction(applyDelete)();
}

function redactReportAuth(snapshot: unknown): unknown {
	if (!snapshot || typeof snapshot !== "object") return snapshot;
	const config = snapshot as {steps?: unknown};
	if (!Array.isArray(config.steps)) return snapshot;
	return {...config, steps: config.steps.map((step) => {
		if (!step || typeof step !== "object" || !step.auth || typeof step.auth !== "object") return step;
		const {tokenEnc, ...auth} = step.auth;
		if (tokenEnc || (typeof auth.token === "string" && auth.token && !isAuthTokenReference(auth.token))) {
			return {...step, auth: {...auth, token: "[REDACTED]"}};
		}
		return step;
	})};
}

export function insertReport(row: {
	loadtestId: string;
	status: LoadtestReportStatus;
	environmentName: string | null;
	configSnapshot: unknown;
	summary: unknown;
	series: unknown;
	samples: unknown;
}): HttpLoadtestReport {
	if (!getLoadtestRow(row.loadtestId)) {
		throw httpError(404, "压测配置不存在");
	}
	const id = nextSnowflakeId();
	const now = unixNow();
	getVaultDb()
		.prepare(
			`INSERT INTO http_loadtest_report (
				id, loadtest_id, created_at, finished_at, status, environment_name,
				config_snapshot_json, summary_json, series_json, samples_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
		)
		.run(
			id,
			row.loadtestId,
			now,
			now,
			row.status,
			row.environmentName,
			JSON.stringify(redactReportAuth(row.configSnapshot)),
			JSON.stringify(row.summary),
			JSON.stringify(row.series),
			JSON.stringify(row.samples)
		);
	return getReport(row.loadtestId, id);
}

export function listReports(loadtestId: string): HttpLoadtestReport[] {
	const rows = getVaultDb()
		.prepare(
			`SELECT * FROM http_loadtest_report WHERE loadtest_id = ? ORDER BY created_at DESC, id`
		)
		.all(loadtestId) as ReportRow[];
	return rows.map(reportRowToPublic);
}

export function getReport(loadtestId: string, reportId: string): HttpLoadtestReport {
	const row = getVaultDb()
		.prepare(`SELECT * FROM http_loadtest_report WHERE loadtest_id = ? AND id = ?`)
		.get(loadtestId, reportId) as ReportRow | undefined;
	if (!row) throw httpError(404, "压测报告不存在");
	return reportRowToPublic(row);
}

export function deleteReport(loadtestId: string, reportId: string): void {
	const result = getVaultDb()
		.prepare(`DELETE FROM http_loadtest_report WHERE loadtest_id = ? AND id = ?`)
		.run(loadtestId, reportId);
	if (result.changes === 0) throw httpError(404, "压测报告不存在");
}
