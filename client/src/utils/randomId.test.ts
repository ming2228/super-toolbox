import assert from "node:assert/strict";
import {test} from "node:test";
import {randomId} from "./randomId.ts";

test("HTTP LAN pages generate unique v4 IDs without randomUUID", () => {
	const lan = {getRandomValues: crypto.getRandomValues.bind(crypto)};
	const ids = new Set(Array.from({length: 128}, () => randomId(lan)));
	assert.equal(ids.size, 128);
	for (const id of ids) assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
});
