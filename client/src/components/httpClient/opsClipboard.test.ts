import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {HttpOp, HttpRequestSummary} from "../../http/httpClient.ts";
import {
	encodeOpsClipboard,
	parseOpsClipboard,
	resolvePastedSendRequests,
	validatePastedOps,
	OPS_CLIPBOARD_ERRORS
} from "./opsClipboard.ts";

const requests: HttpRequestSummary[] = [
	{
		id: "r1",
		name: "login",
		method: "POST",
		folderId: null,
		url: "/login",
		cases: [{id: "c1", name: "ok"}]
	}
];

const otherCollection: HttpRequestSummary[] = [
	{
		id: "r2",
		name: "login",
		method: "POST",
		folderId: null,
		url: "/login",
		cases: [{id: "c2", name: "ok"}]
	}
];

const waitOp: HttpOp = {type: "wait", ms: 200, when: {source: "var", key: "ready", op: "eq", value: "1"}};
const sendOk: HttpOp = {type: "sendRequest", requestId: "r1", caseId: "c1"};
const sendNoCase: HttpOp = {type: "sendRequest", requestId: "r1", caseId: null};

describe("opsClipboard", () => {
	it("round-trips one op including when", () => {
		const text = encodeOpsClipboard([waitOp]);
		assert.deepEqual(parseOpsClipboard(text).ops, [waitOp]);
	});

	it("embeds sendRequest refs for remapping", () => {
		const parsed = parseOpsClipboard(encodeOpsClipboard([sendOk], requests));
		assert.deepEqual(parsed.ops, [sendOk]);
		assert.deepEqual(parsed.sendRefs.r1, {
			name: "login",
			method: "POST",
			url: "/login",
			cases: {c1: "ok"}
		});
	});

	it("still parses v1 clipboard without sendRefs", () => {
		const text = JSON.stringify({v: 1, kind: "http-client-ops", ops: [sendOk]});
		assert.deepEqual(parseOpsClipboard(text), {ops: [sendOk], sendRefs: {}});
	});

	it("rejects bad envelope", () => {
		assert.throws(() => parseOpsClipboard(""), (e: Error) => e.message === OPS_CLIPBOARD_ERRORS.badClipboard);
		assert.throws(() => parseOpsClipboard("{"), (e: Error) => e.message === OPS_CLIPBOARD_ERRORS.badClipboard);
		assert.throws(
			() => parseOpsClipboard(JSON.stringify({v: 1, kind: "nope", ops: [waitOp]})),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.badClipboard
		);
		assert.throws(
			() => parseOpsClipboard(JSON.stringify({v: 1, kind: "http-client-ops", ops: []})),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.badClipboard
		);
	});

	it("rejects unknown op type", () => {
		assert.throws(
			() => parseOpsClipboard(JSON.stringify({v: 1, kind: "http-client-ops", ops: [{type: "nope"}]})),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.badOp
		);
	});

	it("remaps sendRequest onto a same-named request in the target collection", () => {
		const {ops, unbound} = resolvePastedSendRequests(
			[sendOk],
			{r1: {name: "login", method: "POST", url: "/login", cases: {c1: "ok"}}},
			[...requests, ...otherCollection],
			otherCollection
		);
		assert.deepEqual(unbound, []);
		assert.deepEqual(ops, [{type: "sendRequest", requestId: "r2", caseId: "c2"}]);
	});

	it("keeps the original requestId when it still exists and the target has no name match", () => {
		const emptyTarget: HttpRequestSummary[] = [];
		const {ops, unbound} = resolvePastedSendRequests(
			[sendNoCase],
			{},
			requests,
			emptyTarget
		);
		assert.deepEqual(unbound, []);
		assert.deepEqual(ops, [sendNoCase]);
	});

	it("clears requestId instead of failing when nothing matches", () => {
		const {ops, unbound} = resolvePastedSendRequests(
			[{type: "sendRequest", requestId: "351247227055771648", caseId: null, extracts: []}],
			{},
			requests,
			otherCollection
		);
		assert.deepEqual(unbound, ["351247227055771648"]);
		assert.equal((ops[0] as {requestId: string}).requestId, "");
	});

	it("allows unbound sendRequest after resolve", () => {
		validatePastedOps([{type: "sendRequest", requestId: ""}], {phase: "pre", requests});
		validatePastedOps([{type: "sendRequest", requestId: "missing"}], {phase: "pre", requests});
	});

	it("rejects case that does not belong to the resolved request", () => {
		assert.throws(
			() => validatePastedOps([{type: "sendRequest", requestId: "r1", caseId: "nope"}], {phase: "pre", requests}),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.badCase
		);
	});

	it("embeds nested sendRequest refs inside ifBlock", () => {
		const block: HttpOp = {
			type: "ifBlock",
			branches: [
				{
					kind: "if",
					cond: {join: "and", items: []},
					ops: [sendOk]
				}
			]
		};
		const parsed = parseOpsClipboard(encodeOpsClipboard([block], requests));
		assert.deepEqual(parsed.sendRefs.r1, {
			name: "login",
			method: "POST",
			url: "/login",
			cases: {c1: "ok"}
		});
	});

	it("allows print and script inside ifBlock", () => {
		validatePastedOps(
			[
				{
					type: "ifBlock",
					branches: [
						{
							kind: "if",
							cond: {join: "and", items: []},
							ops: [
								{type: "print", message: "hi"},
								{type: "script", code: "pm.console.log(1)"}
							]
						}
					]
				}
			],
			{phase: "pre", requests}
		);
	});

	it("rejects extract inside ifBlock even when pasting to post", () => {
		const block: HttpOp = {
			type: "ifBlock",
			branches: [
				{
					kind: "if",
					cond: {join: "and", items: []},
					ops: [{type: "extract", source: "body", expr: "jsonpath", path: "$.", varKey: "x"}]
				}
			]
		};
		assert.throws(
			() => validatePastedOps([block], {phase: "post", requests}),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.illegalInIfBlock
		);
	});

	it("rejects setHeader nested in ifBlock when pasting to post", () => {
		const block: HttpOp = {
			type: "ifBlock",
			branches: [
				{
					kind: "if",
					cond: {join: "and", items: []},
					ops: [{type: "setHeader", key: "A", value: "1"}]
				}
			]
		};
		assert.throws(
			() => validatePastedOps([block], {phase: "post", requests}),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.setHeaderInPost
		);
	});

	it("rejects extract in pre and setHeader in post", () => {
		assert.throws(
			() =>
				validatePastedOps(
					[{type: "extract", source: "body", expr: "jsonpath", path: "$.", varKey: "x"}],
					{phase: "pre", requests}
				),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.extractInPre
		);
		assert.throws(
			() => validatePastedOps([{type: "setHeader", key: "A", value: "1"}], {phase: "post", requests}),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.setHeaderInPost
		);
	});

	it("round-trips sendRequest ops children", () => {
		const send: HttpOp = {
			type: "sendRequest",
			requestId: "r1",
			caseId: null,
			ops: [
				{kind: "extract", source: "body", expr: "jsonpath", path: "$.token", varKey: "t", scope: "temp"},
				{kind: "if", then: "skipRest", cond: {join: "and", items: [{source: "status", op: "eq", value: "200"}]}},
				{kind: "print", type: "text", value: "done"}
			]
		};
		const parsed = parseOpsClipboard(encodeOpsClipboard([send], requests));
		assert.deepEqual(parsed.ops, [send]);
	});

	it("allows extract in post, setHeader in pre, empty caseId, and matching sendRequest", () => {
		validatePastedOps(
			[{type: "extract", source: "body", expr: "jsonpath", path: "$.", varKey: "x"}],
			{phase: "post", requests}
		);
		validatePastedOps([{type: "setHeader", key: "A", value: "1"}], {phase: "pre", requests});
		validatePastedOps([sendNoCase], {phase: "pre", requests});
		validatePastedOps([sendOk], {phase: "pre", requests});
		validatePastedOps([{type: "sendRequest", requestId: "r1", caseId: ""}], {phase: "pre", requests});
	});
});
