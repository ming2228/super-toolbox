import type {LoopConfig, LoopSavedConfig} from "../../../../shared/httpClientLoop.js";
import {formatJsonTemplate} from "../../../../shared/httpClientLoopValues.js";
import {getVaultDb, unixNow} from "./vaultDb.js";
import {maxLoopConcurrency, vaultDecrypt, vaultEncrypt} from "../../storage/native.js";
import {requireVaultUnlocked, resolveActiveKeyMaterial} from "./vaultService.js";

function invalid(message: string): never {
	throw Object.assign(new Error(`循环配置：${message}`), {statusCode: 400});
}

function object(value: unknown, allowed: string[], label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value) ||
		(Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) invalid(`${label}必须是对象`);
	for (const key of Object.keys(value)) if (!allowed.includes(key)) invalid(`${label}不支持字段 ${key}`);
	return value as Record<string, unknown>;
}

function string(value: unknown, label: string, nonempty = false): asserts value is string {
	if (typeof value !== "string" || (nonempty && !value.trim())) invalid(`${label}必须是${nonempty ? "非空" : ""}字符串`);
}

function optionalString(value: unknown, label: string): void {
	if (value !== undefined) string(value, label);
}

function nullableId(value: unknown, label: string): void {
	if (value !== null) string(value, label, true);
}

function choice(value: unknown, values: string[], label: string): void {
	if (typeof value !== "string" || !values.includes(value)) invalid(`${label}无效`);
}

function array(value: unknown, label: string): unknown[] {
	if (!Array.isArray(value)) invalid(`${label}必须是数组`);
	// Sparse arrays would become null entries on serialization.
	for (let i = 0; i < value.length; i++) if (!(i in value)) invalid(`${label}不能含空项`);
	return value;
}

const compareOps = ["eq", "neq", "contains", "notContains", "exists", "notExists", "empty", "notEmpty", "gt", "gte", "lt", "lte"];
const unaryOps = ["exists", "notExists", "empty", "notEmpty"];

function condition(value: unknown, complete: boolean, ancestors = new Set<object>()): void {
	const item = object(value, ["source", "key", "op", "value", "join", "items"], "停止条件");
	if (ancestors.has(item)) invalid("停止条件不能循环引用");
	ancestors.add(item);
	if ("join" in item) {
		object(item, ["join", "items"], "条件分组");
		choice(item.join, ["and", "or"], "条件分组方式");
		const items = array(item.items, "条件分组");
		if (complete && items.length === 0) invalid("条件分组至少包含一项");
		for (const child of items) condition(child, complete, ancestors);
	} else {
		object(item, ["source", "key", "op", "value"], "条件项");
		if (item.source !== "var") invalid("停止条件只允许变量来源");
		string(item.key, "条件变量", complete);
		choice(item.op, compareOps, "条件操作符");
		optionalString(item.value, "条件值");
		if (complete && !unaryOps.includes(item.op as string) && item.value === undefined) invalid("条件值不能为空");
	}
	ancestors.delete(item);
}

function validateShape(input: unknown): LoopConfig {
	const config = object(input, ["requestId", "caseId", "environmentId", "variables", "indexRules", "execution", "requestParams"], "配置");
	string(config.requestId, "源接口", true);
	nullableId(config.caseId, "源用例");
	nullableId(config.environmentId, "环境");
	const names = new Set<string>();
	function variableName(value: unknown): void {
		string(value, "变量名称", true);
		if (value !== value.trim()) invalid("变量名称不能以空白开头或结尾");
		if (names.has(value)) invalid(`变量名称重复：${value}`);
		names.add(value);
	}
	for (const raw of array(config.variables, "初始化变量")) {
		const variable = object(raw, ["name", "valueType", "value"], "初始化变量");
		variableName(variable.name);
		choice(variable.valueType, ["text", "json"], "变量类型");
		string(variable.value, "变量值");
		if (variable.valueType === "json") {
			try { JSON.parse(variable.value); } catch { invalid(`变量 ${variable.name} 不是有效 JSON`); }
		}
	}
	for (const raw of array(config.indexRules, "索引规则")) {
		const rule = object(raw, ["name", "arrayPath", "mode"], "索引规则");
		variableName(rule.name);
		string(rule.arrayPath, "数组来源", true);
		choice(rule.mode, ["increment", "random"], "索引方式");
		// Sources can come from environment variables or preceding operations;
		// the runtime resolves the current value before selecting an index.
	}
	const execution = object(config.execution, ["mode", "count", "stopCondition", "intervalMs", "onError", "concurrency"], "执行设置");
	choice(execution.mode, ["count", "condition"], "结束方式");
	if (!Number.isSafeInteger(execution.count) || (execution.count as number) <= 0) invalid("执行次数必须是正整数");
	if (execution.concurrency !== undefined && (typeof execution.concurrency !== "number" || !Number.isSafeInteger(execution.concurrency) || execution.concurrency < 1)) invalid("并发线程数必须是正整数");
	if (typeof execution.intervalMs !== "number" || !Number.isFinite(execution.intervalMs) || execution.intervalMs < 0) invalid("间隔必须是非负数");
	choice(execution.onError, ["stop", "continue"], "遇错处理");
	condition(execution.stopCondition, execution.mode === "condition");
	const params = object(config.requestParams, ["path", "query", "headers", "bodyMode", "bodyText", "formItems", "authMode", "auth"], "请求参数");
	for (const field of ["path", "query", "headers"]) {
		for (const raw of array(params[field], field)) {
			const item = object(raw, ["key", "value", "enabled", "remark"], field);
			string(item.key, `${field}名称`);
			string(item.value, `${field}值`);
			optionalString(item.remark, `${field}备注`);
			if (item.enabled !== undefined && typeof item.enabled !== "boolean") invalid(`${field}启用值必须是布尔值`);
		}
	}
	choice(params.bodyMode, ["none", "json", "raw", "urlencoded", "multipart"], "Body 类型");
	string(params.bodyText, "Body 文本");
	if (params.bodyMode === "json" && params.bodyText.trim()) formatJsonTemplate(params.bodyText, 2);
	for (const raw of array(params.formItems, "表单字段")) {
		const item = object(raw, ["id", "key", "value", "enabled", "kind"], "表单字段");
		string(item.id, "表单字段 ID", true);
		string(item.key, "表单字段名称");
		string(item.value, "表单字段值");
		choice(item.kind, ["text", "file"], "表单字段类型");
		if (item.enabled !== undefined && typeof item.enabled !== "boolean") invalid("表单字段启用值必须是布尔值");
	}
	choice(params.authMode, ["none", "bearer", "basic", "custom"], "认证类型");
	const auth = object(params.auth, ["scheme", "token", "username", "password"], "认证参数");
	for (const key of ["scheme", "token", "username", "password"]) optionalString(auth[key], `认证 ${key}`);
	return JSON.parse(JSON.stringify(config)) as LoopConfig;
}

/** Validate both the wire structure and the current source references before saving/running. */
export function validateLoopConfig(input: unknown): LoopConfig {
	const config = validateShape(input);
	if ((config.execution.concurrency ?? 1) > maxLoopConcurrency()) invalid(`并发线程数不能超过 ${maxLoopConcurrency()}`);
	const database = getVaultDb();
	if (!database.prepare("SELECT id FROM http_request WHERE id = ?").get(config.requestId)) invalid("源接口已失效");
	if (config.caseId !== null) {
		const requestCase = database.prepare("SELECT request_id FROM http_request_case WHERE id = ?").get(config.caseId) as {request_id: string} | undefined;
		if (!requestCase || requestCase.request_id !== config.requestId) invalid("源用例已失效或不属于源接口");
	}
	if (config.environmentId !== null && !database.prepare("SELECT id FROM http_environment WHERE id = ?").get(config.environmentId)) invalid("环境已失效，请重新选择");
	return config;
}

type SavedRow = {config_enc: string; config_version: number; update_at: number};

export function getLoopConfig(): LoopSavedConfig | null {
	const row = getVaultDb().prepare("SELECT config_enc, config_version, update_at FROM http_loop_config WHERE id = 1").get() as SavedRow | undefined;
	if (!row) return null;
	requireVaultUnlocked();
	if (row.config_version !== 1) invalid("不支持已保存的配置版本");
	// Deleted sources must remain visible to the UI instead of silently dropping the config.
	const config = validateShape(JSON.parse(vaultDecrypt(row.config_enc, resolveActiveKeyMaterial())));
	return {...config, updateAt: row.update_at};
}

export function saveLoopConfig(config: LoopConfig): LoopSavedConfig {
	requireVaultUnlocked();
	const validated = validateLoopConfig(config);
	const encrypted = vaultEncrypt(JSON.stringify(validated), resolveActiveKeyMaterial());
	const now = unixNow();
	getVaultDb().prepare(`
		INSERT INTO http_loop_config (id, request_id, case_id, config_version, config_enc, update_at)
		VALUES (1, ?, ?, 1, ?, ?)
		ON CONFLICT(id) DO UPDATE SET request_id = excluded.request_id, case_id = excluded.case_id,
			config_version = excluded.config_version, config_enc = excluded.config_enc, update_at = excluded.update_at
	`).run(validated.requestId, validated.caseId, encrypted, now);
	return {...validated, updateAt: now};
}

export function reencryptLoopConfig(fromKey: string, toKey: string): void {
	const database = getVaultDb();
	const row = database.prepare("SELECT config_enc FROM http_loop_config WHERE id = 1").get() as {config_enc: string} | undefined;
	if (!row) return;
	const ciphertext = vaultEncrypt(vaultDecrypt(row.config_enc, fromKey), toKey);
	database.prepare("UPDATE http_loop_config SET config_enc = ? WHERE id = 1").run(ciphertext);
}

export function clearLoopConfig(): void {
	getVaultDb().prepare("DELETE FROM http_loop_config").run();
}
