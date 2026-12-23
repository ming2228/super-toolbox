import {createHash} from "../../storage/native.js";
import mysql, {type Connection, type RowDataPacket} from "../../storage/databases.js";
import type {McpDatabasePermission} from "../../../../shared/mcpPermissions.js";
import {analyzeMcpMysql, editMysqlSql, type McpSqlAnalysis, type SqlName, type SqlRoutine} from "./mysqlMcpSql.js";
import {MysqlQueryBatch} from "./mysqlQueryBatch.js";
import {databaseError, type GuardedMysqlStatement} from "./mysqlWorkbench.js";
import {getVaultDb} from "./vaultDb.js";

type Statement = {sql: string; analysis: McpSqlAnalysis};
type QualifiedName = {schema: string; name: string};
type Routine = {kind: SqlRoutine["kind"]; name: QualifiedName};
type Definition = {fingerprint: string; sql: string | null; mode: string};
type KnownRoutine = {target: Routine; definition?: Definition; analysis?: McpSqlAnalysis; owner?: string};
type SqlEdit = Parameters<typeof editMysqlSql>[1][number];
type Preflight = {
	schema?: string;
	temporary: Set<string>;
	routines: Map<string, KnownRoutine | null>;
	views: Map<string, string | null>;
};
type Dependencies = {
	seen: Set<string>;
	checks: Array<() => Promise<void>>;
	touchesTemporaryTables: boolean;
	readsTemporaryTables: boolean;
};

const temporaryTables = new WeakMap<Connection, Set<string>>();
const maxStatements = 100;
const metadataTimeout = 5_000;
const quoteName = ({schema, name}: QualifiedName) => [schema, name].map((item) => mysql.escapeId(item)).join(".");
const ownerKey = (connectionId: string, {name, kind}: Routine, lowerCase: boolean) =>
	[connectionId, lowerCase ? name.schema.toLowerCase() : name.schema, name.name.toLowerCase(), kind];

function metadataNameMatch(column: "TABLE_SCHEMA" | "TABLE_NAME" | "ROUTINE_SCHEMA", lowerCase: boolean): string {
	return lowerCase ? `BINARY LOWER(${column}) = BINARY LOWER(?)` : `BINARY ${column} = BINARY ?`;
}

export function parseMcpMysqlBatch(sql: string, permissions: ReadonlySet<McpDatabasePermission>): Statement[] {
	let statements: Statement[] = [];
	// A raw CREATE with a compound body is one wire statement. DELIMITER is optional for that case.
	if (/\bCREATE\b[\s\S]*\b(?:PROCEDURE|FUNCTION)\b/i.test(sql)) {
		try {
			const analysis = analyzeMcpMysql(sql);
			if (analysis.change?.kind === "createRoutine") statements = [{sql, analysis}];
		} catch {
			// A script containing routine DDL is split using the client's delimiter below.
		}
	}
	if (!statements.length) {
		const batch = new MysqlQueryBatch(sql, {limitResults: false, rejectExecutableComments: true});
		for (let item = batch.next(); item; item = batch.next()) {
			if (statements.length === maxStatements) databaseError(400, "单次最多执行 100 条 SQL");
			statements.push({sql: item.sql, analysis: analyzeMcpMysql(item.sql)});
		}
	}
	if (!statements.length) databaseError(400, "请输入 SQL");
	for (const [index, {analysis}] of statements.entries()) {
		checkPermissions(permissions, analysis.permissions, index);
	}
	return statements;
}

function checkPermissions(permissions: ReadonlySet<McpDatabasePermission>, required: Iterable<McpDatabasePermission>, index: number) {
	const missing = [...required].filter((permission) => !permissions.has(permission));
	if (missing.length) databaseError(403, "第 " + (index + 1) + " 条 SQL 缺少 MCP 权限 · " + missing.join(", "));
}

function routineOwner(connectionId: string, routine: Routine, definition: Definition, lowerCase: boolean) {
	const found = getVaultDb().prepare(
		"SELECT key_id AS owner, fingerprint FROM mcp_mysql_routine " +
		"WHERE connection_id = ? AND schema_name = ? AND routine_name = ? AND routine_kind = ?"
	).get(...ownerKey(connectionId, routine, lowerCase)) as {owner: string; fingerprint: string} | undefined;
	return found?.fingerprint === definition.fingerprint ? found.owner : undefined;
}

function rememberRoutine(connectionId: string, {target, owner, definition}: KnownRoutine, lowerCase: boolean) {
	if (!owner || !definition) return;
	getVaultDb().prepare(
		"INSERT INTO mcp_mysql_routine (connection_id, schema_name, routine_name, routine_kind, key_id, fingerprint) " +
		"VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (connection_id, schema_name, routine_name, routine_kind) " +
		"DO UPDATE SET key_id = excluded.key_id, fingerprint = excluded.fingerprint"
	).run(...ownerKey(connectionId, target, lowerCase), owner, definition.fingerprint);
}

async function storedRoutine(conn: Connection, target: Routine, lowerCase: boolean): Promise<Definition | undefined> {
	const [rows] = await conn.execute<RowDataPacket[]>({
		sql: "SELECT CREATED AS created, LAST_ALTERED AS altered, SQL_MODE AS mode FROM INFORMATION_SCHEMA.ROUTINES " +
			`WHERE ${metadataNameMatch("ROUTINE_SCHEMA", lowerCase)} AND LOWER(ROUTINE_NAME) = LOWER(?) AND ROUTINE_TYPE = ?`,
		timeout: metadataTimeout
	}, [target.name.schema, target.name.name, target.kind]);
	const metadata = rows[0];
	if (!metadata) return;
	const [show] = await conn.query<RowDataPacket[]>({sql: "SHOW CREATE " + target.kind + " " + quoteName(target.name), timeout: metadataTimeout});
	const sql = show[0]?.[target.kind === "PROCEDURE" ? "Create Procedure" : "Create Function"];
	return {
		sql: typeof sql === "string" ? sql : null,
		mode: String(metadata.mode ?? ""),
		fingerprint: createHash("sha256").update(JSON.stringify([metadata.created, metadata.altered, metadata.mode, sql])).digest()
	};
}

async function viewDefinition(conn: Connection, name: QualifiedName, lowerCase: boolean): Promise<string | null> {
	const match = `WHERE ${metadataNameMatch("TABLE_SCHEMA", lowerCase)} AND ${metadataNameMatch("TABLE_NAME", lowerCase)}`;
	const [rows] = await conn.execute<RowDataPacket[]>({
		sql: "SELECT TABLE_TYPE AS type FROM INFORMATION_SCHEMA.TABLES " + match,
		timeout: metadataTimeout
	}, [name.schema, name.name]);
	if (rows[0]?.type !== "VIEW") return null;
	const [views] = await conn.execute<RowDataPacket[]>({
		sql: "SELECT VIEW_DEFINITION AS definition FROM INFORMATION_SCHEMA.VIEWS " + match,
		timeout: metadataTimeout
	}, [name.schema, name.name]);
	const sql = views[0]?.definition;
	if (typeof sql !== "string" || !sql) databaseError(403, "无法核验 MySQL 视图定义 · " + quoteName(name));
	return sql;
}

export async function authorizeMcpMysqlBatch(
	conn: Connection, connectionId: string, keyId: string, permissions: ReadonlySet<McpDatabasePermission>,
	statements: readonly Statement[], verify: () => void
): Promise<GuardedMysqlStatement[]> {
	const deadline = Date.now() + 20_000;
	const verifyPreflight = () => {
		verify();
		if (Date.now() >= deadline) databaseError(408, "MCP SQL 权限预检超时");
	};
	verifyPreflight();
	const [sessionRows] = await conn.query<{name: string | null; lowerCase: string}[]>({
		sql: "SELECT DATABASE() AS name, @@lower_case_table_names AS lowerCase", timeout: metadataTimeout
	});
	const session = sessionRows[0]!;
	const lowerCase = Number(session.lowerCase) !== 0;
	const normalize = (value: string) => lowerCase ? value.toLowerCase() : value;
	const relationKey = ({schema, name}: QualifiedName) => JSON.stringify([normalize(schema), normalize(name)]);
	const routineKey = ({kind, name}: Routine) => kind + JSON.stringify([normalize(name.schema), name.name.toLowerCase()]);
	const liveTemporary = temporaryTables.get(conn) ?? new Set<string>();
	temporaryTables.set(conn, liveTemporary);
	const state: Preflight = {
		schema: session.name ?? undefined, temporary: new Set(liveTemporary), routines: new Map(), views: new Map()
	};

	const qualify = (name: SqlName, schema: string | undefined): QualifiedName => {
		const schemaName = name.schema ?? schema;
		if (!schemaName) databaseError(400, "请指定默认数据库，或在 SQL 对象名称中注明库名");
		return {schema: schemaName, name: name.name};
	};
	const getRoutine = async (routine: Routine): Promise<KnownRoutine | null> => {
		const key = routineKey(routine);
		if (state.routines.has(key)) return state.routines.get(key)!;
		const definition = await storedRoutine(conn, routine, lowerCase);
		const known = definition ? {target: routine, definition, owner: routineOwner(connectionId, routine, definition, lowerCase)} : null;
		state.routines.set(key, known);
		return known;
	};
	const matchesRoutine = async (routine: Routine, known: KnownRoutine | null) => {
		const current = await storedRoutine(conn, routine, lowerCase);
		if (current?.fingerprint !== known?.definition?.fingerprint || Boolean(current) !== Boolean(known)) {
			databaseError(409, "MySQL 例程定义已变化，请重新执行 SQL · " + quoteName(routine.name));
		}
	};

	const inspect = async (
		analysis: McpSqlAnalysis, schema: string | undefined, index: number, deps: Dependencies, edits?: SqlEdit[]
	): Promise<void> => {
		verifyPreflight();
		checkPermissions(permissions, analysis.permissions, index);
		const isTemporary = (key: string) => edits !== undefined && state.temporary.has(key);
		const readTables = analysis.reads.map((table) => relationKey(qualify(table, schema)));
		if (readTables.some((key) => !isTemporary(key))) {
			checkPermissions(permissions, ["database.read"], index);
		}
		deps.readsTemporaryTables ||= readTables.some(isTemporary);
		deps.touchesTemporaryTables ||= edits === undefined && analysis.changesTemporaryTables;
		for (const reference of analysis.references) {
			const routine = {...reference.routine, name: qualify(reference.routine.name, schema)};
			if (reference.qualification && edits) edits.push({...reference.qualification, text: quoteName(routine.name)});
			const key = "routine:" + routineKey(routine);
			if (deps.seen.has(key)) continue;
			if (deps.seen.size >= maxStatements) databaseError(403, "SQL 引用的例程或视图过多");
			deps.seen.add(key);
			const known = await getRoutine(routine);
			if (!known) databaseError(403, "无法核验 MySQL 例程 · " + quoteName(routine.name));
			if (!known.analysis) {
				const definition = known.definition;
				if (!definition?.sql || /(?:^|,)(?:ANSI_QUOTES|NO_BACKSLASH_ESCAPES)(?:,|$)/.test(definition.mode)) {
					databaseError(403, "无法解析 MySQL 例程定义 · " + quoteName(routine.name));
				}
				const parsed = analyzeMcpMysql(definition.sql, true, lowerCase);
				if (parsed.change?.kind !== "createRoutine" || !parsed.change.invoker) {
					databaseError(403, "MCP 调用的 MySQL 例程需要 SQL SECURITY INVOKER · " + quoteName(routine.name));
				}
				known.analysis = parsed;
			}
			deps.checks.push(() => matchesRoutine(routine, known));
			await inspect(known.analysis, routine.name.schema, index, deps);
		}
		for (const ref of analysis.tables) {
			const table = qualify(ref, schema);
			const key = relationKey(table);
			const visitKey = "view:" + key;
			if (isTemporary(key) || deps.seen.has(visitKey)) continue;
			if (deps.seen.size >= maxStatements) databaseError(403, "SQL 引用的例程或视图过多");
			deps.seen.add(visitKey);
			if (!state.views.has(key)) {
				verifyPreflight();
				state.views.set(key, await viewDefinition(conn, table, lowerCase));
			}
			const sql = state.views.get(key);
			deps.checks.push(async () => {
				if (await viewDefinition(conn, table, lowerCase) !== sql) {
					databaseError(409, "MySQL 视图定义已变化，请重新执行 SQL · " + quoteName(table));
				}
			});
			if (sql) await inspect(analyzeMcpMysql(sql, true, lowerCase), table.schema, index, deps);
		}
	};

	const planned: GuardedMysqlStatement[] = [];
	for (const [index, statement] of statements.entries()) {
		const {sql} = statement;
		const analysis = lowerCase && /\bWITH\b/i.test(sql) ? analyzeMcpMysql(sql, false, lowerCase) : statement.analysis;
		const change = analysis.change;
		const deps: Dependencies = {seen: new Set(), checks: [], touchesTemporaryTables: false, readsTemporaryTables: false};
		const edits: SqlEdit[] = [];
		// Unqualified identifiers inside a routine body are resolved against the routine's database.
		const schema = change?.kind === "createRoutine" ? qualify(change.routine.name, state.schema).schema : state.schema;
		await inspect(analysis, schema, index, deps, edits);
		if (deps.readsTemporaryTables && deps.touchesTemporaryTables) checkPermissions(permissions, ["database.read"], index);
		let rewritten: string | undefined;
		let completed: GuardedMysqlStatement["completed"];
		let invalidateTemporary: (() => void) | undefined;
		if (change?.kind === "use") state.schema = change.schema;
		if (change?.kind === "createTemp" || change?.kind === "dropTable") {
			const apply = (tables: Set<string>) => {
				if (change.kind === "createTemp") tables.add(relationKey(qualify(change.table, schema)));
				else for (const name of change.tables) tables.delete(relationKey(qualify(name, schema)));
			};
			apply(state.temporary);
			if (change.kind === "createTemp") completed = () => apply(liveTemporary);
			else invalidateTemporary = () => apply(liveTemporary);
		}
		if (change?.kind === "createRoutine" || change?.kind === "dropRoutine") {
			const target = {...change.routine, name: qualify(change.routine.name, schema)};
			const key = routineKey(target);
			const previous = await getRoutine(target);
			if (change.kind === "createRoutine") {
				if (change.securityEdit) edits.push(change.securityEdit);
				if (!previous || !change.ifNotExists) {
					// A successful CREATE without IF NOT EXISTS proves that the MCP command created the object.
					if (change.ifNotExists) edits.push({...change.ifNotExists, text: ""});
					const created: KnownRoutine = {target, analysis, owner: keyId};
					state.routines.set(key, created);
					completed = async () => {
							created.definition = await storedRoutine(conn, target, lowerCase);
						if (!created.definition?.sql) databaseError(409, "例程已创建，无法登记其定义 · " + quoteName(target.name));
							rememberRoutine(connectionId, created, lowerCase);
					};
				}
			} else {
				if (!previous || previous.owner !== keyId) checkPermissions(permissions, ["database.drop"], index);
				if (!permissions.has("database.drop")) deps.checks.push(() => matchesRoutine(target, previous));
				// Qualification also distinguishes a stored function from a globally loadable function.
				rewritten = "DROP " + target.kind + (change.ifExists ? " IF EXISTS " : " ") + quoteName(target.name);
				state.routines.set(key, null);
				completed = () => {
					getVaultDb().prepare(
						"DELETE FROM mcp_mysql_routine WHERE connection_id = ? AND schema_name = ? AND routine_name = ? AND routine_kind = ?"
						).run(...ownerKey(connectionId, target, lowerCase));
				};
			}
		}
		if (deps.touchesTemporaryTables && change?.kind !== "createRoutine") {
			state.temporary.clear();
			invalidateTemporary = () => liveTemporary.clear();
		}
		planned.push({
			sql: rewritten ?? editMysqlSql(sql, edits),
			summary: sql.replace(/\s+/g, " ").slice(0, 85),
			check: deps.checks.length || invalidateTemporary ? async () => {
				for (const check of deps.checks) await check();
				invalidateTemporary?.();
			} : undefined,
			completed
		});
	}
	return planned;
}
