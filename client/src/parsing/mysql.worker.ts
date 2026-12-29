import type {DatabaseSqlDiagnostic} from "../../../shared/databaseManager.ts";
import {incremental} from "./incremental.ts";
import {loadParser, serve} from "./runtime.ts";
import url from "../../parser/mysql.wasm?url";

const parser = loadParser(url);
serve<string>(incremental(async sql => {
	const native = (await parser)?.<DatabaseSqlDiagnostic[]>({sql});
	if (native) return native;
	const {validateMysqlQueryEditor} = await import("../../../rust-server/scripts/core/utils/mysqlQueryDiagnostics.ts");
	return validateMysqlQueryEditor(sql);
}));
