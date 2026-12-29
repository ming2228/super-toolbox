import {validateWithParser} from "../../../rust-server/scripts/core/utils/sqlValidateCore.ts";
import type {SqlDialect, SqlSchema} from "../http/quickSql.ts";
import {serve} from "./runtime.ts";

serve<{sql:string; dialect:SqlDialect; schema:SqlSchema}>(async ({sql,dialect,schema}) => {
	const grammar = dialect === "mysql" ? await import("node-sql-parser/build/mysql.js")
		: dialect === "pgsql" ? await import("node-sql-parser/build/postgresql.js")
			: await import("node-sql-parser/build/sqlite.js");
	return validateWithParser(sql, dialect, schema, new grammar.default.Parser());
});
