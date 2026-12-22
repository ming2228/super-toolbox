import hljs from "highlight.js/lib/core";
import java from "highlight.js/lib/languages/java";
import {linesFromHighlightHtml, type HighlightLine} from "../git/diffHighlight.ts";

hljs.registerLanguage("java", java);

export function javaLines(source: string): HighlightLine[] {
	const code = source.replace(/\r\n?/g, "\n");
	const lines = code.split("\n");
	// Avoid holding up stepping on very large generated classes.
	if (code.length <= 300_000) {
		const html = hljs.highlight(code, {language: "java", ignoreIllegals: true}).value;
		const result = linesFromHighlightHtml(html, lines.length);
		if (result) return result;
	}
	return lines.map(text => [{text, className: null}]);
}
