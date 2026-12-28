import assert from "node:assert/strict";
import {test} from "node:test";
import {setImmediate} from "node:timers/promises";
import {JsonAutosave, InvalidDraft, saveDelay} from "./jsonAutosave.ts";
import {MiB} from "./jsonPages.ts";

test("uses the four byte tiers and resets idle time after each input",async t=>{
	t.mock.timers.enable({apis:["setTimeout"]});
	let writes=0;
	const queue=new JsonAutosave(async()=>{writes++;});
	for (const [size,ms] of [[MiB,500],[MiB+1,1500],[10*MiB,1500],[10*MiB+1,2000],[100*MiB,2000],[100*MiB+1,3000]]) {
		assert.equal(saveDelay(size),ms);
		const before=writes;
		for (let i=0;i<8;i++) {
			queue.edit(size);
			t.mock.timers.tick(ms-1);
			await setImmediate();
			assert.equal(writes,before);
		}
		t.mock.timers.tick(1);
		await setImmediate();
		assert.equal(writes,before+1);
		assert.equal(queue.snapshot().phase,"saved");
	}
});

test("parallel flushes coalesce and wait for the newest draft",async()=>{
	const gate=Promise.withResolvers<void>();
	const seen:string[]=[];
	let draft="v1",busy=false;
	const queue=new JsonAutosave(async()=>{
		assert.equal(busy,false);
		busy=true;
		seen.push(draft);
		await gate.promise;
		busy=false;
	});
	queue.edit(1);
	const first=queue.flush();
	await setImmediate();
	assert.equal(queue.snapshot().phase,"saving");
	draft="v2";queue.edit(2);
	draft="v3";queue.edit(3);
	const second=queue.flush();
	gate.resolve();
	await Promise.all([first,second]);
	assert.deepEqual(seen,["v1","v3"]);
	assert.equal(queue.snapshot().phase,"saved");
});

test("stale failure never clears a newer edit or restarts its timer",async t=>{
	t.mock.timers.enable({apis:["setTimeout"]});
	const gate=Promise.withResolvers<void>();
	let attempts=0;
	const queue=new JsonAutosave(async()=>{ if (++attempts===1) await gate.promise; });
	queue.edit(1);t.mock.timers.tick(500);
	await setImmediate();
	queue.edit(1);
	gate.reject(new Error("offline"));
	await setImmediate();
	assert.equal(queue.snapshot().phase,"editing");
	t.mock.timers.tick(500);
	await setImmediate();
	assert.equal(attempts,2);
	assert.equal(queue.snapshot().phase,"saved");
});

test("invalid syntax pauses, a network error is retryable, reset cancels timers",async t=>{
	t.mock.timers.enable({apis:["setTimeout"]});
	let attempts=0;
	const queue=new JsonAutosave(async()=>{
		attempts++;
		if (attempts===1) throw new InvalidDraft("bad");
		if (attempts===2) throw new Error("offline");
	});
	queue.edit(1);
	await assert.rejects(queue.flush(),/bad/);
	assert.equal(queue.snapshot().phase,"invalid");
	queue.edit(1);
	await assert.rejects(queue.flush(),/offline/);
	assert.equal(queue.snapshot().phase,"failed");
	await queue.flush();
	assert.equal(queue.snapshot().phase,"saved");
	queue.edit(1);
	queue.reset();
	t.mock.timers.tick(3000);
	await setImmediate();
	assert.equal(attempts,3);
});
