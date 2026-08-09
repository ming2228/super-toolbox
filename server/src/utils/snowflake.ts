let seq = 0;
let lastMs = 0;
const EPOCH = 1704067200000n; // 2024-01-01 UTC
const WORKER = 1n;

export function nextSnowflakeId(): string {
	let ms = BigInt(Date.now());
	if (ms === BigInt(lastMs)) {
		seq = (seq + 1) & 0xfff;
		if (seq === 0) {
			while (ms <= BigInt(lastMs)) ms = BigInt(Date.now());
		}
	} else {
		seq = 0;
	}
	lastMs = Number(ms);
	const id = ((ms - EPOCH) << 22n) | (WORKER << 12n) | BigInt(seq);
	return id.toString();
}
