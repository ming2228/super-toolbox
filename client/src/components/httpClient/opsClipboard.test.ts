import {describe, it} from "node:test";
import assert from "node:assert/strict";
import type {HttpOp, HttpRequestSummary} from "../../http/httpClient.ts";
import {
	encodeOpsClipboard,
	parseOpsClipboard,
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

const waitOp: HttpOp = {type: "wait", ms: 200, when: {source: "var", key: "ready", op: "eq", value: "1"}};
const sendOk: HttpOp = {type: "sendRequest", requestId: "r1", caseId: "c1"};
const sendNoCase: HttpOp = {type: "sendRequest", requestId: "r1", caseId: null};

describe("opsClipboard", () => {
	it("round-trips one op including when", () => {
		const text = encodeOpsClipboard([waitOp]);
		assert.deepEqual(parseOpsClipboard(text), [waitOp]);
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

	it("rejects sendRequest missing from collection or empty id", () => {
		assert.throws(
			() => validatePastedOps([{type: "sendRequest", requestId: "missing"}], {phase: "pre", requests}),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.missingRequest
		);
		assert.throws(
			() => validatePastedOps([{type: "sendRequest", requestId: ""}], {phase: "pre", requests}),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.missingRequest
		);
	});

	it("rejects case that does not belong to the request", () => {
		assert.throws(
			() => validatePastedOps([{type: "sendRequest", requestId: "r1", caseId: "nope"}], {phase: "pre", requests}),
			(e: Error) => e.message === OPS_CLIPBOARD_ERRORS.badCase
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
