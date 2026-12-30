export type TextBaseline = {content: string; textVersion?: string; formatted?: boolean};
export type TextChange = {from: number; to: number; text: string};

// One contiguous replacement, with UTF-16 offsets matching JS editors.
// Compare blocks so an edit near the end of a large document stays cheap.
export function difference(old: string, next: string): TextChange {
	let from = 0, to = old.length, end = next.length;
	const block = 4096;
	while (from + block <= to && from + block <= end && next.startsWith(old.slice(from, from + block), from)) from += block;
	while (from < to && from < end && old.charCodeAt(from) === next.charCodeAt(from)) from++;
	if (from && /[\uD800-\uDBFF]/.test(old[from - 1])) from--;
	while (to - from >= block && end - from >= block && next.endsWith(old.slice(to - block, to), end)) {
		to -= block;
		end -= block;
	}
	while (from < to && from < end && old.charCodeAt(to - 1) === next.charCodeAt(end - 1)) {
		to--;
		end--;
	}
	if (to < old.length && /[\uDC00-\uDFFF]/.test(old[to])) {
		to++;
		end++;
	}
	return {from, to, text: next.slice(from, end)};
}

export function saveBody(content: string, base?: TextBaseline) {
	const textVersion = base?.textVersion;
	// A prettified view can differ from the stored text. Only patch known
	// exact baselines. Older services do not issue a text version.
	if (base && textVersion && !base.formatted && content.length >= 1024) {
		const change = difference(base.content, content);
		if (change.text.length + 128 < content.length) return {change, textVersion};
	}
	return {json_text: content, textVersion};
}

// A failed or cancelled upload must drain outstanding writes before DELETE.
// Do not abort a PUT in flight, since the server could finish it after cleanup.
export async function uploadPages(count: number, lanes: number, signal: AbortSignal,
	send: (index: number, stopped: () => boolean) => Promise<void>, progress: (done: number) => void) {
	let next = 0, done = 0;
	let failure: {error: unknown} | undefined;
	const stopped = () => !!failure || signal.aborted;
	async function worker() {
		while (!stopped() && next < count) {
			try {
				await send(next++, stopped);
				if (!stopped()) progress(++done);
			} catch (error) {
				failure ??= {error};
			}
		}
	}
	await Promise.all(Array.from({length: Math.min(lanes, count)}, worker));
	signal.throwIfAborted();
	if (failure) throw failure.error;
}
