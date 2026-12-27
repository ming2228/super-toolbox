// Keep the same queue across searches so superseded scans still count towards the limit.
export function createScanQueue() {
	let running = 0;
	const waiting: (() => void)[] = [];
	return async function schedule<T>(run: () => Promise<T>, current: () => boolean): Promise<T | undefined> {
		if (running >= 3) await new Promise<void>(resolve => waiting.push(resolve));
		else running++;
		try {
			if (current()) return await run();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else running--;
		}
	};
}
