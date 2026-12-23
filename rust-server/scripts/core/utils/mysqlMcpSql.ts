import {MySQL} from "dt-sql-parser/dist/parser/mysql/index.js";
import {MySqlParser, type ProgramContext} from "dt-sql-parser/dist/lib/mysql/MySqlParser.js";
import type {McpDatabasePermission} from "../../../../shared/mcpPermissions.js";
import {MysqlQueryBatch} from "./mysqlQueryBatch.js";
import {databaseError, mysqlReadFunctions} from "./mysqlWorkbench.js";

type Rule = NonNullable<ProgramContext["parent"]>;
export type SqlName = {schema?: string; name: string};
export type SqlRoutineKind = "PROCEDURE" | "FUNCTION";
export type SqlRoutine = {kind: SqlRoutineKind; name: SqlName};
type SqlEdit = {start: number; end: number; text: string};
type RoutineReference = {routine: SqlRoutine; qualification?: Omit<SqlEdit, "text">};
type SqlChange =
	| {kind: "use"; schema: string}
	| {kind: "createTemp"; table: SqlName}
	| {kind: "dropTable"; tables: SqlName[]}
	| {kind: "createRoutine"; routine: SqlRoutine; ifNotExists?: Omit<SqlEdit, "text">; invoker: boolean; securityEdit?: SqlEdit}
	| {kind: "dropRoutine"; routine: SqlRoutine; ifExists: boolean};

export type McpSqlAnalysis = {
	permissions: Set<McpDatabasePermission>;
	reads: SqlName[];
	tables: SqlName[];
	references: RoutineReference[];
	change?: SqlChange;
	changesTemporaryTables: boolean;
};

const mysql = new MySQL();
const wrappers = new Set(["sqlStatement", "ddlStatement", "dmlStatement", "administrationStatement", "utilityStatement"]);
const readStatements = new Set(["showStatement", "simpleDescribeStatement", "fullDescribeStatement"]);
const selectRules = new Set(["selectStatement", "tableStatement", "setOperations"]);
const safeFunctions = new Set([...mysqlReadFunctions,
	"ANY_VALUE", "CHARSET", "COLLATION", "CONNECTION_ID", "CURRENT_DATE", "CURRENT_ROLE", "DATEDIFF",
	"FIRST_VALUE", "GROUP_CONCAT", "INET6_ATON", "INET6_NTOA", "INET_ATON", "INET_NTOA", "JSON_KEYS",
	"JSON_MERGE_PATCH", "JSON_REMOVE", "JSON_REPLACE", "JSON_SET", "JSON_TYPE", "JSON_VALID", "LAST_VALUE",
	"MAKEDATE", "PERCENT_RANK", "POSITION", "REGEXP_INSTR", "REGEXP_LIKE", "REGEXP_REPLACE", "REGEXP_SUBSTR",
	"SEC_TO_TIME", "STR_TO_DATE", "TIME", "TIME_FORMAT", "TIME_TO_SEC", "USER", "VAR_POP", "VAR_SAMP"]);

const kindOf = (node: Rule) => MySqlParser.ruleNames[node.ruleIndex];
const rules = (node: Rule) => (node.children ?? []).filter((child): child is Rule => "ruleIndex" in child);
const child = (node: Rule, kind: string) => rules(node).find((item) => kindOf(item) === kind);
const children = (node: Rule, kind: string) => rules(node).filter((item) => kindOf(item) === kind);
const token = (node: Rule, name: string) => node.children?.some((item) =>
	!("ruleIndex" in item) && item.getText().toUpperCase() === name);

function collect(node: Rule, kind: string): Rule[] {
	if (kindOf(node) === kind) return [node];
	return rules(node).flatMap((item) => collect(item, kind));
}

function denied(message: string): never {
	return databaseError(403, message);
}

function identifierName(text: string): string {
	if (/^\x60(?:\x60\x60|[^\x60])+\x60$/.test(text)) return text.slice(1, -1).replace(/\x60\x60/g, "\x60");
	if (/^[\w$\u0080-\uffff]+$/.test(text)) return text;
	return denied("无法确认 SQL 标识符");
}

function sqlName(node: Rule | undefined): SqlName {
	const id = node && (kindOf(node) === "fullId" ? node : child(node, "fullId"));
	if (!id) return denied("无法确认 SQL 对象名称");
	const identifiers = rules(id).map((part) => identifierName(part.getText().replace(/^\./, "")));
	if (identifiers.length === 1) return {name: identifiers[0]!};
	if (identifiers.length === 2) return {schema: identifiers[0]!, name: identifiers[1]!};
	return denied("无法确认 SQL 对象的库名");
}

function localName(node: Rule): string {
	const name = node.getText();
	return (/^\x60/.test(name) ? name.slice(1, -1).replace(/\x60\x60/g, "\x60") : name).toLowerCase();
}

function command(node: Rule): Rule {
	while (wrappers.has(kindOf(node)!)) {
		const items = rules(node);
		if (items.length !== 1) return denied("无法确认 SQL 操作");
		node = items[0]!;
	}
	return node;
}

function findCteReferences(roots: readonly Rule[], lowerCase: boolean): Set<Rule> {
	const references = new Set<Rule>();
	// Only fold ASCII, where MySQL's filesystem charset and JavaScript agree.
	const cteKey = (name: string) => lowerCase ? name.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : name;

	const visit = (node: Rule, enclosing: ReadonlySet<string>): ReadonlySet<string> => {
		if (kindOf(node) === "tableName" && enclosing.size && node.parent &&
			["tableSourceItem", "tableStatement"].includes(kindOf(node.parent)!)) {
			const {schema, name} = sqlName(node);
			if (!schema && enclosing.has(cteKey(name))) references.add(node);
		}
		const declaration = child(node, "withClause") ?? node;
		const list = child(declaration, "commonTableExpressions");
		let visible = enclosing;
		if (list) {
			const names = new Set(enclosing);
			const recursive = token(declaration, "RECURSIVE");
			for (let entry: Rule | undefined = list; entry; entry = child(entry, "commonTableExpressions")) {
				const alias = child(entry, "uid");
				const query = child(entry, "dmlStatement");
				if (!alias || !query) denied("无法确认 CTE 定义");
				const name = cteKey(identifierName(alias.getText()));
				if (recursive) names.add(name);
				visit(query, names);
				names.add(name);
			}
			visible = names;
		}
		for (const item of rules(node)) {
			if (item !== list && item !== declaration) visit(item, visible);
		}
		return visible;
	};

	let visible: ReadonlySet<string> = new Set();
	for (const root of roots) visible = visit(root, visible);
	return references;
}

function distinctNames(names: SqlName[]): SqlName[] {
	return [...new Map(names.map((item) => [JSON.stringify([item.schema, item.name]), item])).values()];
}

function interval(node: Rule): Omit<SqlEdit, "text"> {
	if (!node.start || !node.stop) return denied("无法确认 SQL 位置");
	return {start: node.start.start, end: node.stop.stop + 1};
}

export function editMysqlSql(sql: string, edits: readonly SqlEdit[]): string {
	const chars = Array.from(sql);
	for (const {start, end, text} of [...edits].sort((a, b) => b.start - a.start)) {
		chars.splice(start, end - start, text);
	}
	return chars.join("");
}

export function analyzeMcpMysql(sql: string, definition = false, lowerCaseTables = false): McpSqlAnalysis {
	// Versioned comments can execute on MySQL while being skipped by the parser.
	if (/\/\*(?:!|M!)/i.test(sql)) {
		const scanner = new MysqlQueryBatch(sql, {limitResults: false, rejectExecutableComments: true});
		while (scanner.next()) {
			// Scan every part of a compound statement in the same quote mode.
		}
	}
	const errors = mysql.validate(sql);
	if (errors.length) databaseError(400, "无法解析 MySQL SQL · " + errors[0]!.message.slice(0, 300));
	const commands = mysql.parse(sql).singleStatement().flatMap((item) => {
		const statement = item.sqlStatement();
		return statement ? [command(statement)] : [];
	});
	// The grammar exposes a leading WITH separately for some MySQL 8 statements.
	const roots = commands.length === 2 && kindOf(commands[0]!) === "withStatement" &&
		!commands[0]!.parent?.parent?.parent?.getText().endsWith(";") &&
		["selectStatement", "setOperations", "updateStatement", "deleteStatement", "insertStatement", "replaceStatement"].includes(kindOf(commands[1]!)!)
		? commands : commands.length === 1 && kindOf(commands[0]!) !== "withStatement" ? commands : [];
	if (!roots.length) denied("无法确认单条 MySQL 语句");

	const cteReferences = /\bWITH\b/i.test(sql) ? findCteReferences(roots, lowerCaseTables) : new Set<Rule>();
	const viewSourceTables = (node: Rule) => collect(node, "tableName")
		.filter((table) => !cteReferences.has(table)).map(sqlName);
	const result: McpSqlAnalysis = {
		permissions: new Set(), reads: [], tables: [], references: [], changesTemporaryTables: false
	};
	const addRead = (tables: SqlName[]) => {
		result.reads.push(...tables);
		result.tables.push(...tables);
	};
	const recordChange = (change: SqlChange, insideRoutine: boolean) => {
		if (change.kind === "createTemp" || change.kind === "dropTable") result.changesTemporaryTables = true;
		if (insideRoutine && change.kind !== "createTemp" && change.kind !== "dropTable") {
			denied("MCP 例程体不支持此操作");
		}
		if (!insideRoutine) result.change = change;
	};

	const inspect = (node: Rule, insideRoutine: boolean, locals: ReadonlySet<string>) => {
		const kind = kindOf(node)!;
		if (selectRules.has(kind) || kind === "withStatement") return;
		if (readStatements.has(kind)) {
			if (token(node, "ANALYZE")) denied("MCP SQL 不支持执行式 EXPLAIN");
			result.permissions.add("database.read");
			return;
		}
		switch (kind) {
			case "insertStatement":
			case "replaceStatement":
			case "updateStatement":
			case "deleteStatement": {
				const operation = kind === "replaceStatement" ? "insert" : kind.slice(0, -9);
				result.permissions.add(("database." + operation) as McpDatabasePermission);
				if (kind === "replaceStatement") result.permissions.add("database.delete");
				if (kind === "insertStatement" && child(node, "updatedElement")) result.permissions.add("database.update");
				const tables = viewSourceTables(node);
				result.tables.push(...tables);
				if (kind === "updateStatement" || kind === "deleteStatement") {
					const join = child(node, kind === "updateStatement" ? "multipleUpdateStatement" : "multipleDeleteStatement");
					const sources = join && child(join, "tableSources");
					if (sources) addRead(viewSourceTables(sources));
				} else {
					// INSERT/REPLACE can read via TABLE as well as SELECT.
					addRead(tables.slice(1));
				}
				return;
			}
			case "createTable": {
				if (!token(node, "TEMPORARY")) denied("MCP 创建表需要 TEMPORARY");
				const base = child(node, "tableName");
				if (base) addRead([sqlName(base)]);
				recordChange({kind: "createTemp", table: sqlName(child(node, "tableNameCreate"))}, insideRoutine);
				return;
			}
			case "dropTable": {
				if (!token(node, "TEMPORARY")) result.permissions.add("database.drop");
				const tables = collect(node, "tableName").map(sqlName);
				recordChange({kind: "dropTable", tables}, insideRoutine);
				return;
			}
			case "dropDatabase":
			case "dropView":
			case "dropIndex":
			case "truncateTable":
				result.permissions.add("database.drop");
				return;
			case "createProcedure":
			case "createFunction": {
				const routine = {
					kind: kind === "createProcedure" ? "PROCEDURE" as const : "FUNCTION" as const,
					name: sqlName(child(node, kind === "createProcedure" ? "fullId" : "functionNameCreate"))
				};
				const security = children(node, "routineOption").filter((option) =>
					token(option, "SECURITY"));
				if (security.length > 1) denied("例程只能指定一次 SQL SECURITY");
				const invoker = Boolean(security[0] && token(security[0], "INVOKER"));
				if (!definition && (child(node, "ownerStatement") || (security.length && !invoker))) {
					denied("MCP 创建的例程使用 SQL SECURITY INVOKER");
				}
				const body = child(node, "routineBody") ?? child(node, "returnStatement");
				if (!body) denied("无法确认 MySQL 例程体");
				const {start} = interval(body);
				const securityEdit = security.length ? undefined : {start, end: start, text: "SQL SECURITY INVOKER "};
				const ifNotExists = child(node, "ifNotExists");
				recordChange({kind: "createRoutine", routine, ifNotExists: ifNotExists && interval(ifNotExists),
					invoker, securityEdit}, insideRoutine);
				return;
			}
			case "dropProcedure":
			case "dropFunction":
				recordChange({kind: "dropRoutine", routine: {
					kind: kind === "dropProcedure" ? "PROCEDURE" : "FUNCTION",
					name: sqlName(child(node, kind === "dropProcedure" ? "fullId" : "functionName"))
				}, ifExists: Boolean(child(node, "ifExists"))}, insideRoutine);
				return;
			case "callStatement":
				result.references.push({routine: {kind: "PROCEDURE", name: sqlName(child(node, "fullId"))}});
				return;
			case "useStatement":
				recordChange({kind: "use", schema: sqlName(child(node, "databaseName")).name}, insideRoutine);
				return;
			case "transactionStatement":
				if (!insideRoutine && rules(node).some((item) =>
					["startTransaction", "commitWork", "rollbackWork", "savePointStatement", "rollbackStatement", "releaseStatement"].includes(kindOf(item)!))) return;
				return denied("MCP SQL 不支持此事务操作");
			case "setStatement": {
				const variables = children(node, "variableClause");
				if (variables.length && variables.every((variable) => {
					const value = variable.getText();
					return /^@(?!@)/.test(value) || (rules(variable).length === 1 && child(variable, "uid")?.getText() === value &&
						locals.has(localName(variable)));
				})) return;
				return denied("MCP SQL 中 SET 仅支持用户变量和例程局部变量");
			}
			default:
				return denied("MCP SQL 不支持此语句 · " + kind);
		}
	};

	const visit = (node: Rule, insideRoutine: boolean, locals: ReadonlySet<string>) => {
		const kind = kindOf(node)!;
		if (kind === "sqlStatement" || (kind === "dmlStatement" && node.parent && kindOf(node.parent) !== "sqlStatement")) {
			inspect(command(node), insideRoutine, locals);
		}
		if (selectRules.has(kind) || kind === "tableValueConstructor") addRead(viewSourceTables(node));
		if (kind === "intoClause" && (token(node, "OUTFILE") || token(node, "DUMPFILE"))) {
			denied("MCP SQL 不支持服务器文件输出");
		}
		if (kind === "functionCall") {
			const nameNode = child(node, "functionName");
			const functionToken = node.start?.text?.toUpperCase() ?? "";
			if (nameNode) {
				const name = sqlName(nameNode);
				if (name.schema || !safeFunctions.has(functionToken)) {
					if (definition && !name.schema) denied("已保存例程中的自定义函数需要带库名");
					result.references.push({routine: {kind: "FUNCTION", name},
						qualification: name.schema ? undefined : interval(nameNode)});
				}
			} else if (!safeFunctions.has(functionToken)) {
				denied("无法确认 SQL 函数 · " + functionToken);
			}
		}
		if (kind === "blockStatement") {
			const variables = children(node, "declareVariable").flatMap((variable) =>
				children(child(variable, "uidList") ?? variable, "uid").map(localName));
			locals = new Set([...locals, ...variables]);
		}
		for (const item of rules(node)) visit(item, insideRoutine, locals);
	};

	for (const root of roots) {
		inspect(root, false, new Set());
		const inRoutine = ["createProcedure", "createFunction"].includes(kindOf(root)!);
		const parameters = rules(root).filter((item) => ["procedureParameter", "functionParameter"].includes(kindOf(item)!))
			.flatMap((parameter) => children(parameter, "uid").map(localName));
		visit(root, inRoutine, new Set(parameters));
	}
	return {...result, reads: distinctNames(result.reads), tables: distinctNames(result.tables)};
}
