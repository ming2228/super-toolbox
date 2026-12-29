export function remaining(ttl: number, start: number, now: number) {
	return Math.max(0, ttl - Math.floor(Math.max(0, now - start) / 1000));
}

export function calibrateAfter(seconds: number) {
	return seconds > 3600 ? 60 : seconds > 60 ? 30 : Math.max(1, Math.min(5, seconds));
}

export function reserveKeys(pending: Set<string>, keys: string[]) {
	return keys.filter(key => {
		if (pending.has(key)) return false;
		pending.add(key);
		return true;
	});
}
