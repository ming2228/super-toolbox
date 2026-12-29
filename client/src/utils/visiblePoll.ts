// Only for UI status reads. Session leases and task heartbeats must keep running.
export function visiblePoll(read: () => Promise<void | false>, interval: number | (() => number), page = document) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false, running = false, resumed = false, failures = 0;
	function stop() {
		disposed = true;
		clearTimeout(timer);
		page.removeEventListener("visibilitychange", visibility);
	}
	async function tick() {
		if (disposed || page.hidden || running) return;
		running = true;
		resumed = false;
		try {
			if (await read() === false) return stop();
			failures = 0;
		} catch {
			failures = Math.min(3, failures + 1);
		} finally {
			running = false;
		}
		if (disposed || page.hidden) return;
		const delay = typeof interval === "number" ? interval : interval();
		timer = setTimeout(tick, resumed ? 0 : delay * 2 ** failures);
	}
	function visibility() {
		clearTimeout(timer);
		if (page.hidden) return;
		if (running) resumed = true;
		else void tick();
	}
	page.addEventListener("visibilitychange", visibility);
	void tick();
	return stop;
}
