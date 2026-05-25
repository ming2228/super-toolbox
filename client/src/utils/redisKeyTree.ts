const GLOB_ESCAPE_RE = /[*?[\]\\]/g;

export function resolveDelimiter(value?: string): string {
	const d = value?.trim();
	return d || ":";
}

export function escapeGlobSegment(segment: string): string {
	return segment.replace(GLOB_ESCAPE_RE, "\\$&");
}
