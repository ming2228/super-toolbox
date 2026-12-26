import {MySQL} from "@codemirror/lang-sql";
import {mysql} from "sql-formatter";

// CodeMirror omits TYPE and some newer reserved words such as RANK.
const keywords = new Set([
	...(MySQL.spec.keywords ?? "").split(/\s+/),
	...(MySQL.spec.types ?? "").split(/\s+/),
	...mysql.tokenizerOptions.reservedKeywords,
	"type"
].map(word => word.toLowerCase()));

export const isMysqlKeyword = (name: string) => keywords.has(name.toLowerCase());
export const quoteMysqlIdentifier = (name: string) => "`" + name.replaceAll("`", "``") + "`";
export const mysqlIdentifier = (name: string) =>
	/^[a-z_$][\w$]*$/i.test(name) && !isMysqlKeyword(name) ? name : quoteMysqlIdentifier(name);
