import assert from "node:assert/strict";
import test from "node:test";
import {CompletionContext, insertCompletionText, pickedCompletion, type CompletionSource} from "@codemirror/autocomplete";
import {MySQL} from "@codemirror/lang-sql";
import {EditorState, type TransactionSpec} from "@codemirror/state";
import type {EditorView} from "@codemirror/view";
import {mysqlCompletionSource} from "./mysqlCompletion.ts";

function fixture(calls: string[] = []) {
	return mysqlCompletionSource({
		database: "shop", databases: ["shop", "archive"],
		load: async db => {
			calls.push(db);
			if (db === "archive") return [[db, "users", "old_id"]];
			return [[db, "users", "id"], [db, "users", "openid"], [db, "users", "name"],
				[db, "member", "id"], [db, "member", "mini_open_id"], [db, "open_douyin", "other"],
				[db, "wechat_log", "random"]];
		}
	});
}
const source = fixture();

async function complete(text: string, provider: CompletionSource = source) {
	const pos = text.indexOf("|");
	const state = EditorState.create({doc: text.replace("|", ""), selection: {anchor: pos}, extensions: [MySQL.language]});
	const result = await provider(new CompletionContext(state, pos, false));
	const options = result?.options ?? [];
	return {state, result, options, labels: options.map(o => o.label)};
}

test("common statements and clause tails outrank aliases and unrelated tables", async () => {
	const cases = [
		["se|", "select"], ["Se|", "select"], ["select * from users w|", "where"],
		["select openid from users w left join member s on s.mini_open_id = w.openid\nw|", "where"],
		["select * from users w left j|", "join"], ["select * from users where id = 1 an|", "and"],
		["select * from users where id = 1 and name li|", "like"],
		["select * from users group b|", "by"], ["select * from users group by name h|", "having"],
		["select * from users order by id d|", "desc"], ["select * from users order by id desc l|", "limit"],
		["select 'a;b' from member; se|", "select"]
	];
	for (const [text, expected] of cases) assert.equal((await complete(text)).labels[0], expected, text);
});

test("prioritizes UNION and UNION ALL at the end of a SELECT", async () => {
	for (const text of [
		"select * from bzg_mini_shop\nu|", "select * from users UN|", "select 1 uni|",
		"select id from users\nun|\nselect id from member", "select id from users un|;",
		"select id from users where id = 1 u|", "select id from users group by id u|",
		"select id from users group by id having count(*) > 1 u|",
		"select * from users w join member m on w.id=m.id u|",
		"select * from (select id from users un|) v",
		"select id from users union all select id from member un|"
	]) {
		assert.deepEqual((await complete(text)).labels.slice(0, 2), ["union", "union all"], text);
	}
	for (const text of ["u|", "select * from u|", "select id u| from users", "select * from users u| where id=1", "update users set name = 1 u|",
		"delete from users where id = 1 u|", "select * from users; u|"]) {
		assert.ok(!(await complete(text)).labels.some(label => label.startsWith("union")), text);
	}
});

async function checkUnionCompletion(text: string, expected: string) {
	const {state, result, options, labels} = await complete(text);
	assert.deepEqual(labels.slice(0, 2), ["union", "union all"], text);
	assert.ok(result);
	const {from, to = state.selection.main.head} = result;
	for (const option of options.slice(0, 2)) {
		let edits = 0;
		const view = {
			state,
			dispatch(...specs: TransactionSpec[]) {
				const transaction = this.state.update(...specs);
				if (transaction.docChanged) edits++;
				this.state = transaction.state;
			}
		};
		const apply = option.apply ?? option.label;
		if (typeof apply === "string") {
			view.dispatch({...insertCompletionText(state, apply, from, to), annotations: pickedCompletion.of(option)});
		} else {
			apply(view as unknown as EditorView, option, from, to);
		}
		assert.equal(edits, 1, text);
		assert.equal(view.state.doc.toString(), expected.replace("|", option.label), text);
		assert.ok(view.state.selection.main.empty, text);
		assert.equal(view.state.selection.main.head, expected.indexOf("|") + option.label.length, text);
	}
}

test("accepting UNION wraps a SELECT with its own ORDER BY or LIMIT in one edit", async () => {
	for (const tail of ["limit 10", "limit 10 offset 2", "limit 2, 10", "order by id", "order by id desc", "order by id asc limit 1"]) {
		const query = "select id from users " + tail;
		await checkUnionCompletion(query + "\nun|;", "(" + query + ")\n|;");
	}
	assert.equal((await complete("select id from users limit 10 o|")).labels[0], "offset");
});

test("UNION only wraps the current branch and preserves the surrounding SQL", async () => {
	const query = "SELECT id FROM users LIMIT 1";
	for (const prefix of ["select 'a;b';\n  ", "select id from member union all\n", "/* keep */ "]) {
		await checkUnionCompletion(prefix + query + " U|N\nselect 2", prefix + "(" + query + ") |\nselect 2");
	}
	await checkUnionCompletion("select * from (" + query + " u|) t", "select * from ((" + query + ") |) t");
	await checkUnionCompletion(query + " -- keep\nu|", "(" + query + ") -- keep\n|");
	await checkUnionCompletion(query + " u| /* keep */;", "(" + query + ") | /* keep */;");
	await checkUnionCompletion(query + " u| -- keep\nSELECT 2", "(" + query + ") | -- keep\nSELECT 2");
	const cte = "with c as (select id from users) ";
	await checkUnionCompletion(cte + "select id from c limit 1 u|", cte + "(select id from c limit 1) |");
	await checkUnionCompletion(cte + "(select id from c limit 1) u|", cte + "(select id from c limit 1) |");
	await checkUnionCompletion("(select 1 limit 2) union all select 2 order by 1 u| (select 3)",
		"(select 1 limit 2) union all (select 2 order by 1) | (select 3)");
});

test("UNION leaves plain and already parenthesized queries unchanged", async () => {
	for (const query of [
		"select id from users", "select id from users where name = 'limit 1'",
		"select id from (select id from users order by id limit 1) t", "(select id from users limit 1)",
		"((select 1) union all (select 2))", "((select 1 limit 1))"
	]) {
		await checkUnionCompletion(query + " u|", query + " |");
	}
	await checkUnionCompletion("select 1 where exists((select 2 limit 1) u|)", "select 1 where exists((select 2 limit 1) |)");
});

test("does not suggest UNION inside unfinished clauses or after non-SELECT statements", async () => {
	for (const text of [
		"select 1 limit u|", "select 1 limit 2, u|", "select 1 limit 2 offset u|",
		"select id from users order by u|", "select id from users order by id, u|",
		"select id from users order by id u| limit 2", "select 1 limit 2 u| offset 1",
		"select 1 limit 1 u| union all select 2", "select 1 limit 1 u| /* keep */ union select 2",
		"select 1\nselect 2 limit 1 u|", "select 1\nupdate users set id = 1 limit 2 u|",
		"update users set id = 1 limit 2 u|", "delete from users order by id u|"
	]) {
		assert.ok(!(await complete(text)).labels.some(label => label.startsWith("union")), text);
	}
});

test("suggests UNION modifiers and limits the next query to its own sources", async () => {
	const left = "select id from users union ";
	assert.deepEqual((await complete(left + "|")).labels, ["all", "distinct", "select"]);
	assert.deepEqual((await complete(left + "a|")).labels, ["all"]);
	assert.deepEqual((await complete(left + "/* next */ d|")).labels, ["distinct"]);
	for (const modifier of ["all", "distinct"]) {
		assert.deepEqual((await complete(left + modifier + " |")).labels, ["select"]);
		assert.deepEqual((await complete(left + modifier + " se|")).labels, ["select"]);
	}
	const right = await complete(left + "all select | from member");
	assert.deepEqual(right.options.filter(o => o.type === "property").map(o => o.label), ["id", "mini_open_id"]);
});

test("looks past the cursor and suppresses irrelevant schema objects", async () => {
	for (const prefix of ["op", "open", "OPEN"]) {
		const {labels, options} = await complete("select " + prefix + "| from users");
		assert.equal(labels[0], "openid");
		assert.deepEqual(options.filter(o => o.type !== "function").map(o => o.label), ["openid"]);
	}
	const {labels} = await complete("select | from users");
	assert.deepEqual(labels.slice(0, 3), ["id", "openid", "name"]);
	assert.ok(labels.includes("count") && labels.includes("distinct"));
	assert.ok(!labels.includes("other") && !labels.includes("member"));
	assert.deepEqual((await complete("select * from op|")).labels, ["open_douyin", "shop"]);
	assert.deepEqual((await complete("select * from users where w|")).labels.includes("wechat_log"), false);
	assert.deepEqual((await complete("select | from unknown")).labels.includes("openid"), false);
	assert.deepEqual((await complete("select * from users where |")).labels.slice(0, 3), ["id", "openid", "name"]);
});

test("qualified columns, aliases and ambiguous names insert only the requested identifier", async () => {
	const join = " from users w join member s on s.id=w.id";
	assert.deepEqual((await complete("select s.|" + join)).labels, ["id", "mini_open_id"]);
	assert.deepEqual((await complete("select *" + join + " where w.|")).labels, ["id", "openid", "name"]);
	assert.deepEqual((await complete("select bad.|" + join)).labels, []);
	const {options} = await complete("select id|" + join);
	assert.deepEqual(options.filter(o => o.label === "id").map(o => o.apply), ["w.id", "s.id"]);
	const {result} = await complete("select op|enid from users");
	assert.deepEqual([result?.from, result?.to], [7, 13]);
	assert.equal((await complete("select `op|` from users")).options[0].apply, "`openid`");
});

test("applying a column completion qualifies it exactly once in the current query", async () => {
	const provider = mysqlCompletionSource({
		database: "shop", databases: ["shop"],
		load: async db => [[db, "bzg_mini_shop", "create_time"], [db, "bzg_mini_shop", "type"], [db, "type", "type"],
			[db, "users", "id"], [db, "other", "id"], [db, "Order", "Key"]]
	});
	for (const [text, label, expected] of [
		["select * from bzg_mini_shop u where crea|", "create_time", "u.create_time"],
		["select u.crea| from bzg_mini_shop as u", "create_time", "u.create_time"],
		["select crea| from bzg_mini_shop", "create_time", "create_time"],
		["select * from users u join bzg_mini_shop b on crea|", "create_time", "b.create_time"],
		["select * from users u where exists(select 1 from bzg_mini_shop b where crea|)", "create_time", "b.create_time"],
		["select * from users u union all select crea| from bzg_mini_shop s", "create_time", "s.create_time"],
		["select crea| from (select create_time from bzg_mini_shop) x", "create_time", "x.create_time"],
		["select id| from users join other using(id)", "id", "users.id"],
		["select * from users u join other o using (id|)", "id", "id"],
		["insert into bzg_mini_shop (ty|) values (1)", "type", "`type`"],
		["select * from ty|", "type", "`type`"],
		["select * from Or|", "Order", "`Order`"],
		["select ke| from `Order` `group`", "Key", "`group`.`Key`"],
		["select ke| from Order as group", "Key", "`group`.`Key`"],
		["select group.ke| from `Order` as group", "Key", "`group`.`Key`"],
		["select ty| from bzg_mini_shop u", "type", "u.`type`"],
		["select ty| from bzg_mini_shop as Type", "type", "`Type`.`type`"],
		["select Type.ty| from bzg_mini_shop as Type", "type", "`Type`.`type`"],
		["select `Type`.`ty|` from bzg_mini_shop as `Type`", "type", "`Type`.`type`"],
		["select type.ty| from `type`", "type", "`type`.`type`"]
	]) {
		const {result, options, state} = await complete(text, provider);
		const option = options.find(o => o.label === label);
		assert.ok(result && typeof option?.apply === "string", text);
		const updated = state.update({changes: {from: result.from, to: result.to, insert: option.apply}});
		assert.equal(updated.state.doc.toString(), text.replace(/(?:`?\w+`?\.)?`?\w+\|`?/, expected), text);
	}
});

test("supports CTEs, subqueries, DML, semicolons and comments", async () => {
	assert.deepEqual((await complete("with c as (select name as nickname from users) select c.| from c")).labels, ["nickname"]);
	assert.deepEqual((await complete("select a.| from (select * from archive.users) a")).labels, ["old_id"]);
	assert.deepEqual((await complete("select * from users w where exists(select s.| from member s)")).labels, ["id", "mini_open_id"]);
	for (const text of ["update users set |", "insert into users (|) values (1)"]) {
		assert.deepEqual((await complete(text)).labels, ["id", "openid", "name"]);
	}
	const second = await complete("select 'x;y' from member; select op| from users");
	assert.equal(second.labels[0], "openid");
	assert.deepEqual(second.options.filter(o => o.type !== "function").map(o => o.label), ["openid"]);
	for (const text of ["select 'se|'", "select \"se|\"", "select 1 -- se|", "select /* se| */ 1", "# se|"]) {
		assert.equal((await complete(text)).result, null);
	}
});

test("reuses concurrent metadata lookups and separates explicit databases", async () => {
	const requests: string[] = [];
	const provider = fixture(requests);
	await complete("se|", provider);
	assert.deepEqual(requests, []);
	await Promise.all(["select o| from users", "select op| from users", "select * from u|"].map(s => complete(s, provider)));
	assert.deepEqual(requests, ["shop"]);
	assert.deepEqual((await complete("select * from archive.|", provider)).labels, ["users"]);
	assert.deepEqual((await complete("select u.| from archive.users u", provider)).labels, ["old_id"]);
	assert.deepEqual(requests, ["shop", "archive"]);
});

test("function completion preserves existing parentheses and positions the caret", async () => {
	for (const [text, expected] of [["select date| from users", "select date_format() from users"], ["select date|(created) from users", "select date_format(created) from users"]]) {
		const {state, result, options, labels} = await complete(text);
		assert.deepEqual(labels.slice(0, 5), ["date", "date_format", "date_add", "date_sub", "datediff"]);
		const option = options[1];
		assert.ok(typeof option.apply === "function" && result);
		const view = {state, dispatch(spec: TransactionSpec) { this.state = state.update(spec).state; }};
		option.apply(view as unknown as EditorView, option, result.from, result.to!);
		assert.equal(view.state.doc.toString(), expected);
		assert.equal(view.state.selection.main.head, expected.indexOf("(") + 1);
	}
});

test("restricts USING and ON to visible columns and handles result aliases", async () => {
	const start = "select * from users w join member s ";
	assert.deepEqual((await complete(start + "using (|)")).options.map(o => o.apply), ["id"]);
	assert.deepEqual((await complete(start + "using (id) w|")).labels, ["where"]);
	assert.deepEqual((await complete(start + "on b.| join users b on b.id=w.id")).labels, []);
	assert.equal((await complete("select count(distinct op|) from users")).labels[0], "openid");
	assert.equal((await complete("select count(*) as total from users order by tot|")).labels[0], "total");
	const where = await complete("select count(*) as total from users where tot|");
	assert.ok(where.labels.includes("sec_to_time"));
	assert.deepEqual(where.options.filter(o => o.type !== "function"), []);
});

test("keeps aggregate and window functions out of row filters", async () => {
	const rows = await complete("select * from users where |");
	assert.ok(rows.labels.includes("ifnull") && !rows.labels.includes("count") && !rows.labels.includes("row_number"));
	const groups = await complete("select id from users group by id having |");
	assert.ok(groups.labels.includes("count") && !groups.labels.includes("row_number"));
	assert.ok((await complete("select row_n| from users")).labels.includes("row_number"));
});

test("fuzzy completion keeps scope and highlights original label offsets", async () => {
	const provider = mysqlCompletionSource({
		database: "shop", databases: ["shop", "bzg_test_v1"],
		load: async db => [[db, "bzg_mini_user", "is_auth"], [db, "mini_api_blacklist", "is_admin"]]
	});
	for (const [sql, label, ranges] of [
		["select * from mini|", "bzg_mini_user", [4, 8]],
		["select * from miniu|", "bzg_mini_user", [4, 8, 9, 10]],
		["select * from MINIuser|", "bzg_mini_user", [4, 8, 9, 13]],
		["select * from bzgmini|", "bzg_mini_user", [0, 3, 4, 8]],
		["select * from bmu|", "bzg_mini_user", [0, 1, 4, 5, 9, 10]],
		["select * from bzg_mini_user where isa|", "is_auth", [0, 2, 3, 4]],
		["select a.ia| from bzg_mini_user a", "is_auth", [0, 1, 3, 4]],
		["select jsona|", "json_arrayagg", [0, 4, 5, 6]],
		["select jsagg|", "json_arrayagg", [0, 2, 5, 6, 11, 13]],
		["slt|", "select", [0, 1, 2, 3, 5, 6]],
		["use testv|", "bzg_test_v1", [4, 8, 9, 10]],
		["select mu| from bzg_mini_user mini_user", "mini_user", [0, 1, 5, 6]]
	] as const) {
		const {result, options} = await complete(sql, provider);
		const option = options.find(o => o.label === label);
		assert.ok(option, sql);
		assert.deepEqual(result?.getMatch?.(option), ranges, sql);
	}
	assert.deepEqual((await complete("select * from mini|", provider)).labels, ["mini_api_blacklist", "bzg_mini_user"]);
	assert.ok(!(await complete("select isa| from bzg_mini_user", provider)).labels.includes("is_admin"));
});

test("ranks exact, prefix, compact, substring, initials and subsequence matches in order", async () => {
	const tables = ["apple_beta", "axxb", "prefix_a_b", "prefix_ab", "a_b", "abc", "ab"];
	const provider = mysqlCompletionSource({
		database: "shop", databases: ["shop"], load: async db => tables.map(name => [db, name, "id"])
	});
	const {labels} = await complete("select * from ab|", provider);
	assert.deepEqual(labels, ["ab", "abc", "a_b", "prefix_ab", "prefix_a_b", "apple_beta", "axxb"]);
});
