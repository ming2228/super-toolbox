import assert from "node:assert/strict";
import test from "node:test";
import {CompletionContext, type CompletionSource} from "@codemirror/autocomplete";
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

test("looks past the cursor and suppresses irrelevant schema objects", async () => {
	for (const prefix of ["op", "open", "OPEN"]) {
		const {labels} = await complete("select " + prefix + "| from users");
		assert.deepEqual(labels, ["openid"]);
	}
	const {labels} = await complete("select | from users");
	assert.deepEqual(labels.slice(0, 3), ["id", "openid", "name"]);
	assert.ok(labels.includes("count") && labels.includes("distinct"));
	assert.ok(!labels.includes("other") && !labels.includes("member"));
	assert.deepEqual((await complete("select * from op|")).labels, ["open_douyin"]);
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

test("supports CTEs, subqueries, DML, semicolons and comments", async () => {
	assert.deepEqual((await complete("with c as (select name as nickname from users) select c.| from c")).labels, ["nickname"]);
	assert.deepEqual((await complete("select a.| from (select * from archive.users) a")).labels, ["old_id"]);
	assert.deepEqual((await complete("select * from users w where exists(select s.| from member s)")).labels, ["id", "mini_open_id"]);
	for (const text of ["update users set |", "insert into users (|) values (1)"]) {
		assert.deepEqual((await complete(text)).labels, ["id", "openid", "name"]);
	}
	assert.deepEqual((await complete("select 'x;y' from member; select op| from users")).labels, ["openid"]);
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
		assert.deepEqual(labels.slice(0, 5), ["date_format", "date_add", "date_sub", "datediff", "date"]);
		const option = options[0];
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
	assert.deepEqual((await complete("select count(*) as total from users where tot|")).labels, []);
});

test("keeps aggregate and window functions out of row filters", async () => {
	const rows = await complete("select * from users where |");
	assert.ok(rows.labels.includes("ifnull") && !rows.labels.includes("count") && !rows.labels.includes("row_number"));
	const groups = await complete("select id from users group by id having |");
	assert.ok(groups.labels.includes("count") && !groups.labels.includes("row_number"));
	assert.ok((await complete("select row_n| from users")).labels.includes("row_number"));
});
