// A backup must not race a debounced or queued edit, even in a hidden HTTP pane.
let pending = 0;

export function hasPendingHttpSave() {
	return pending > 0;
}

export async function trackHttpSave<T>(save: Promise<T>) {
	pending++;
	try {
		return await save;
	} finally {
		pending--;
	}
}

export function scheduleHttpSave(save: () => void, delay: number) {
	pending++;
	let scheduled = true;
	const timer = setTimeout(() => {
		scheduled = false;
		pending--;
		save();
	}, delay);
	return () => {
		if (!scheduled) return;
		scheduled = false;
		clearTimeout(timer);
		pending--;
	};
}
