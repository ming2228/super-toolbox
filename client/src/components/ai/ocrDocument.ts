import {parseTable} from "./table.ts";

export function tidy(text: string) {
	return text.replace(/\r\n?/g, "\n").split("\n").map(line => line.trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function gridMarkdown(raw: string) {
	const rows = parseTable(raw);
	if (!rows.length) return raw;
	const lines = rows.map(row => "| " + row.map(v => v.replace(/\|/g, "\\|").replace(/\n/g, " ")).join(" | ") + " |");
	lines.splice(1, 0, "| " + rows[0].map(() => "---").join(" | ") + " |");
	return "\n\n" + lines.join("\n") + "\n\n";
}

// Only infer a title from an isolated short first line. The original is always retained.
export function asMarkdown(text: string) {
	return text.replace(/\r\n?/g, "\n").trim()
		.replace(/^([^\n]{1,60})\n\n(?=\S)/, (all, title: string) =>
			/^[\p{L}]/u.test(title) && !/[。！？.!?:：]$/.test(title) ? "# " + all : all)
		.replace(/^[ \t]*[•●▪]\s*/gm, "- ")
		.replace(/\\\[([\s\S]*?)\\\]/g, (_, tex) => "\n\n$$\n" + tex.trim() + "\n$$\n\n")
		.replace(/\\\((.+?)\\\)/g, (_, tex) => "$" + tex + "$")
		.replace(/<table\b[^>]*>[\s\S]*?<\/table>|<fcel>.*<nl>/gi, gridMarkdown)
		.replace(/^(?:[^\n|]*\|[^\n]*\n)+(?:[^\n|]*\|[^\n]*)$/gm, raw =>
			/^\s*\|?\s*:?-{3}/m.test(raw) ? raw : gridMarkdown(raw)).trim();
}

export function sealData(text: string) {
	const lines = tidy(text).split("\n").filter(Boolean);
	const single = (pattern: RegExp) => {
		const matches = lines.filter(value => pattern.test(value));
		return matches.length === 1 ? matches[0] : undefined;
	};
	return {文字: text, 单位: single(/(?:公司|中心|学校|银行|医院|委员会|事务所)$/),
		印章类型: single(/^(?:合同|财务|发票|业务|人事|技术|审计)专用章$|^公章$/),
		编号: single(/^\d{6,24}$/)};
}
