/** Redis SCAN 使用 glob 通配符（非正则）。无通配符的纯文本按「包含」匹配。 */
export function normalizeScanPattern(pattern: string): string {
	const p = pattern.trim();
	if (!p) return "*";
	if (/[*?[\]]/.test(p)) return p;
	return `*${p}*`;
}
