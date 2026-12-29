import assert from "node:assert/strict";
import {test} from "node:test";
import {convertText, explicitTimestamp} from "./stringTools.ts";

test("UTF8 and strict standard Base64 match the native service", () => {
	for (const input of ["", "\uFEFFa","abc","💡中文\0".repeat(20000),"ab"]) {
		const encoded = convertText({input,decode:false});
		assert.equal(encoded,Buffer.from(input).toString("base64"));
		assert.equal(convertText({input:encoded,decode:true}),input);
	}
	for (const input of ["aA","Zh==","A===","AA\n=","YWJj ","a_b/"]) assert.throws(()=>convertText({input,decode:true}));
	assert.equal(convertText({input:"/w==",decode:true}),"�");
});

test("zone-independent timestamps preserve floor for pre-epoch seconds", () => {
	assert.equal(explicitTimestamp("1969-12-31T23:59:59.999Z","s"),"-1");
	assert.equal(explicitTimestamp("1970-01-01T08:00:00+08:00","ms"),"0");
	assert.equal(explicitTimestamp("2027-02-29T00:00:00Z","s"),null);
	assert.equal(explicitTimestamp("2026-12-29 12:00","s"),undefined);
});
