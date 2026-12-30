import {test} from "node:test";
import assert from "node:assert/strict";
import {exactJson} from "./exactJson.ts";

test("structured views protect repeated keys and round trip exact numeric tokens",()=>{
	const text='[{"n":1234567890123456789,"decimal":0.1000}]';
	assert.equal(exactJson.stringify(exactJson.parse(text,null,true)),text);
	const duplicate='[{"first":1,"first":2}]';
	assert.throws(()=>exactJson.parse(duplicate,null,true),/重复字段名/);
	assert.deepEqual(exactJson.parse(duplicate),[{first:2}]);
});
