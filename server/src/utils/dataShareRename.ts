export function applyRenameSuffix(name: string, suffix: string): string {
	const s = suffix.trim();
	if (!s) throw Object.assign(new Error("请填写改名后缀"), {statusCode: 400});
	return s.startsWith("-") ? name + s : `${name}-${s}`;
}
