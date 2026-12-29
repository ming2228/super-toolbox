import {test} from "node:test";
import assert from "node:assert/strict";
import {visiblePoll} from "./visiblePoll.ts";

test("background reads pause, resume once without overlap and terminal state stops", async t => {
	t.mock.timers.enable({apis:["setTimeout"]});
	const page = Object.assign(new EventTarget(), {hidden:true});
	const show = (value: boolean) => { page.hidden = !value; page.dispatchEvent(new Event("visibilitychange")); };
	let count = 0, release!: () => void;
	const stop = visiblePoll(async () => {
		if (++count === 1) await new Promise<void>(resolve => release = resolve);
		else if (count === 2) throw Error("offline");
		else return false;
	}, 10, page as Document);
	assert.equal(count,0);
	show(true); show(false); show(true);
	t.mock.timers.tick(500);
	assert.equal(count,1);
	release(); await Promise.resolve(); await Promise.resolve();
	t.mock.timers.tick(0); await Promise.resolve();
	assert.equal(count,2);
	t.mock.timers.tick(19); assert.equal(count,2);
	t.mock.timers.tick(1); await Promise.resolve();
	show(true); t.mock.timers.tick(1000);
	assert.equal(count,3);
	stop();
});
