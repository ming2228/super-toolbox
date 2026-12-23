import assert from "node:assert/strict";
import {it} from "node:test";
import {buildDraft, buildEnvironment, copyName, environment, logEncodingFields, refreshBuildDraft, variables} from "./profileFields.ts";

it("defaults missing log encodings independently and keeps distinct choices on edit or copy", () => {
	assert.deepEqual(logEncodingFields(), {buildLogEncoding: "auto", runLogEncoding: "auto"});
	assert.deepEqual(logEncodingFields({buildLogEncoding: "gbk"}), {buildLogEncoding: "gbk", runLogEncoding: "auto"});
	const saved = {buildLogEncoding: "utf-8", runLogEncoding: "gb18030"} as const;
	assert.deepEqual(logEncodingFields(saved), saved);
});

it("loads plaintext only for editing and distinguishes deletion, replacement and empty values", () => {
	const rows = variables({FIRST: "original", SECOND: "old", THIRD: "drop"});
	assert.deepEqual(environment(rows, ""), {FIRST: "original", SECOND: "old", THIRD: "drop"});
	rows.pop();
	rows[1].value = " updated ";
	rows.push({name: " NEW ", value: ""});
	assert.deepEqual(environment(rows, ""), {FIRST: "original", SECOND: " updated ", NEW: ""});
	assert.throws(() => environment([...rows, {name: "FIRST ", value: ""}], ""), /重复/);
	assert.throws(() => environment([{name: "", value: ""}], ""), /名称/);
});

it("keeps multiline values and separates missing local variables", () => {
	const rows = variables({FIRST: "a\nb"}, ["SECOND"]);
	assert.deepEqual(environment(rows, ""), {FIRST: "a\nb", SECOND: ""});
	assert.ok(!rows[1].saved);
});

it("suggests an unused name without reserving it before save", () => {
	assert.equal(copyName("demo", ["demo"]), "demo - 副本");
	assert.equal(copyName("demo", ["demo - 副本", "demo - 副本 2"]), "demo - 副本 3");
});

it("groups Maven inputs, preserves edits and omits unset optional variables", () => {
	const fields = {required: ["DB_USER"], optional: ["DB_USER", "EMPTY", "OPT"]};
	const draft = buildDraft(fields, variables({OPT: "saved", CUSTOM: "manual"}, ["DB_USER", "EMPTY"]));
	assert.deepEqual(draft.optional.map(row => row.name), ["EMPTY", "OPT"]);
	assert.deepEqual(draft.custom.map(row => row.name), ["CUSTOM"]);
	assert.throws(() => buildEnvironment(draft), /DB_USER/);
	draft.required[0].value = "edited";
	assert.deepEqual(buildEnvironment(draft), {DB_USER: "edited", OPT: "saved", CUSTOM: "manual"});
	draft.custom.push({name: "EMPTY", value: "duplicate"});
	assert.throws(() => buildEnvironment(draft), /重复/);
});

it("fresh drafts never reuse same-named values from another Maven profile", () => {
	const fields = {required: ["DB_USER"], optional: []};
	const original = buildDraft(fields, variables({DB_USER: "first"}));
	const other = buildDraft(fields);
	assert.equal(other.required[0].value, "");
	other.required[0].value = "second";
	assert.equal(original.required[0].value, "first");
});

it("only enforced checks block saving, even when an ordinary reference has no default", () => {
	const draft = buildDraft({
		required: ["CHECK"], suggested: ["CHECK", "REF", "UNSET"], optional: ["REF", "DEFAULT"],
	}, variables({REF: "saved"}));
	assert.deepEqual(draft.suggested.map(row => row.name), ["REF", "UNSET"]);
	assert.deepEqual(draft.optional.map(row => row.name), ["DEFAULT"]);
	assert.throws(() => buildEnvironment(draft), /CHECK/);
	draft.required[0].value = "ok";
	assert.deepEqual(buildEnvironment(draft), {CHECK: "ok", REF: "saved"});
	draft.suggested[0].value = "";
	assert.deepEqual(buildEnvironment(draft), {CHECK: "ok"});
});

it("regroups edits across modules without turning empty hints into custom variables", () => {
	const first = buildDraft({required: ["OLD"], suggested: ["REF", "BLANK"], optional: ["OPT"]},
		variables({OLD: "saved", CUSTOM: ""}));
	first.suggested[0].value = "edited";
	const second = refreshBuildDraft({required: ["REF"], suggested: ["NEW"], optional: []}, first);
	assert.deepEqual(buildEnvironment(second), {OLD: "saved", REF: "edited", CUSTOM: ""});
	assert.equal(second.required[0].value, "edited");
	const back = refreshBuildDraft({required: ["OLD"], suggested: ["REF"], optional: []}, second);
	assert.deepEqual(back.custom, first.custom);
	assert.deepEqual(back.required, first.required);
	assert.equal(back.suggested[0].value, "edited");
});

it("retains masked variables through profile discovery without sending empty replacements", () => {
	const fields = {required: ["A"], optional: ["B"]};
	const draft = buildDraft(fields, variables({A: null, B: null}));
	assert.deepEqual(buildEnvironment(refreshBuildDraft(fields, draft)), {A: null, B: null});
	draft.required[0].value = "new";
	assert.deepEqual(buildEnvironment(draft), {A: "new", B: null});
});
