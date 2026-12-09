import {useMemo} from "react";
import hljs from "highlight.js/lib/core";
import sql from "highlight.js/lib/languages/sql";

const language = "mysql-ddl";

hljs.registerLanguage(language, (api) => {
	const base = sql(api);
	return {
		...base,
		contains: [
			{className: "symbol", begin: /`/, end: /`/, contains: [{begin: /``/}]},
			{className: "type", begin: /\b(?:TINYINT|MEDIUMINT|DATETIME|YEAR|ENUM|JSON)\b/i},
			{className: "keyword", begin: /\b(?:AUTO_INCREMENT|CHARSET|COLLATE|COMMENT|ENGINE|UNSIGNED|ZEROFILL)\b/i},
			...(base.contains ?? [])
		]
	};
});

export function highlightDatabaseDdl(value: string): string {
	// Highlight.js escapes the original SQL and generates its own token spans.
	return hljs.highlight(value, {language, ignoreIllegals: true}).value;
}

export default function DatabaseDdlCode({value, className}: {value: string; className: string}) {
	const html = useMemo(() => highlightDatabaseDdl(value), [value]);
	return <pre className={className}><code className="database-ddl-syntax" dangerouslySetInnerHTML={{__html: html}} /></pre>;
}
