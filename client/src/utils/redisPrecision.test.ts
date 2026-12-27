import {test} from "node:test";
import assert from "node:assert/strict";
import {redisCollection, checkedScore, scoreText} from "./redisPrecision.ts";

test("editing a saved ZSet score preserves the exact integer digits", () => {
	for (const raw of ["1000000000000000128", "-1000000000000000128", "0.125", "0"]) {
		const saved = JSON.parse(JSON.stringify(checkedScore(raw)));
		assert.equal(scoreText(saved), raw);
		assert.equal(checkedScore(scoreText(saved)), saved);
	}
});

test("preserve Redis members and nested JSON through the ordinary HTTP transport", () => {
	const values = '[9007199254740993,0.123456789012345678901,{"id":98765432109876543210},"0001"]';
	for (const type of ["list","set"] as const) {
		assert.deepEqual(JSON.parse(JSON.stringify(redisCollection(type, values))),
			["9007199254740993","0.123456789012345678901",'{"id":98765432109876543210}',"0001"]);
	}
	assert.deepEqual(redisCollection("hash",'{"k":1.2300,"id":9007199254740993}'), {k:"1.2300",id:"9007199254740993"});
	assert.deepEqual(redisCollection("zset",'[{"member":9007199254740993,"score":0.125}]'),
		[{member:"9007199254740993",score:0.125}]);
	assert.throws(() => redisCollection("zset",'[{"member":"abc","score":9007199254740993}]'), /Score/);
});

test("ZSet rejects non-numeric score types before string coercion", () => {
	for (const score of [[1], [["1"]], {}, {isLosslessNumber:true, value:"1"}, true, false, null]) {
		assert.throws(() => redisCollection("zset", JSON.stringify([{member:"x", score}])), /Score/);
	}
	assert.throws(() => checkedScore({toString: () => "1"}), /Score/);
	assert.equal(checkedScore(1.5), 1.5);
	assert.deepEqual(redisCollection("zset", '[{"member":"x","score":"1.5e2"}]'), [{member:"x", score:150}]);
});

test("ZSet scores cannot be silently rounded", () => {
	for (const raw of ["0.1234567890123456789","1e400","1e-400","1000000000000000100","",null]) {
		assert.throws(() => checkedScore(raw), /Score/);
	}
	for (const raw of ["0.100","1e-5","-9007199254740991","0"]) assert.equal(checkedScore(raw), Number(raw));
});
