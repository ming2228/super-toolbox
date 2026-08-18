import {format} from "sql-formatter";
import type {SqlDialect} from "../http/quickSql.ts";
import {withPlaceholdersProtected} from "./sqlPlaceholders.ts";

const LANGUAGE: Record<SqlDialect, "mysql" | "postgresql" | "sqlite"> = {
	mysql: "mysql",
	pgsql: "postgresql",
	sqlite: "sqlite"
};

/** Pretty-print SQL using the project's dialect. Throws if the text cannot be parsed. */
export function formatSql(sql: string, dialect: SqlDialect): string {
	return withPlaceholdersProtected(sql, (body) =>
		format(body, {
			language: LANGUAGE[dialect],
			tabWidth: 2,
			keywordCase: "upper",
			linesBetweenQueries: 1
		})
	);
}
