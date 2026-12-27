import {test} from "node:test";
import assert from "node:assert/strict";
import {sameScript, toggleFavorite, type Script} from "./scriptFavorites.ts";

test("recent scripts and the editor use the same language and code identity", () => {
	const js: Script = {language:"javascript", code:"return data;"};
	const ts: Script = {...js, language:"typescript"};
	const other = {...js, code:"return data.id;"};
	const history = [ts, js, other];
	const favorites = toggleFavorite([ts, other], history[1]);
	assert.deepEqual(favorites, [js, ts, other]);
	assert.ok(favorites.some(item => sameScript(item, {...js})));
	assert.deepEqual(toggleFavorite(favorites, {...js}), [ts, other]);
	assert.deepEqual(toggleFavorite([...favorites, {...js}], js), [ts, other]);
	assert.deepEqual(history, [ts, js, other]);
	history.splice(1, 1);
	assert.deepEqual(favorites, [js, ts, other]);
});
