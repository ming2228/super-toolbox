import {formatDialect, postgresql, sqlite, type DialectOptions} from "sql-formatter";
import type {SqlDialect} from "../http/quickSql.ts";
import {mysqlFormatDialect} from "./mysqlFormat.ts";
import {withPlaceholdersProtected} from "./sqlPlaceholders.ts";

const LANGUAGE: Record<SqlDialect, DialectOptions> = {
	mysql: mysqlFormatDialect,
	pgsql: postgresql,
	sqlite
};

/** Pretty-print SQL using the project's dialect. Throws if the text cannot be parsed. */
export function formatSql(sql: string, dialect: SqlDialect): string {
	return withPlaceholdersProtected(sql, (body) =>
		formatDialect(body, {
			dialect: LANGUAGE[dialect],
			tabWidth: 2,
			keywordCase: "upper",
			linesBetweenQueries: 1
		})
	);
}
