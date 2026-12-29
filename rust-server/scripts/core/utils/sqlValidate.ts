import nodeSqlParser from "../../storage/parser.js";
import type {SqlDialect, SqlSchema} from "./sqlTypes.js";
import {validateWithParser} from "./sqlValidateCore.js";
export type {SqlDiagnostic, SqlValidateResult} from "./sqlValidateCore.js";

export function validateSql(sql: string, dialect: SqlDialect, schema: SqlSchema) {
	return validateWithParser(sql, dialect, schema, new nodeSqlParser.Parser());
}
