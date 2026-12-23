import {databaseDdlBusyMessage, databaseDdlFailureMessage, type DatabaseColumnDdl, type DatabaseSqlAliasKind,
	type DatabaseSqlHover} from "../../../shared/databaseManager.ts";
import {highlightDatabaseDdl} from "./DatabaseDdlCode.tsx";

const aliasLabels: Record<DatabaseSqlAliasKind, string> = {
	table: "表别名", column: "字段别名", cte: "公用表表达式", derivedColumn: "派生字段"
};

export function ddlMessage(message: string): string {
	return message === databaseDdlBusyMessage ? databaseDdlBusyMessage : databaseDdlFailureMessage;
}

export function renderDatabaseSqlHover(hover: DatabaseSqlHover | DatabaseColumnDdl, connectionName: string): HTMLElement {
	const card = document.createElement("div");
	card.className = "database-sql-hover";
	if (hover.kind === "unavailable") {
		card.textContent = hover.message;
		return card;
	}

	const details = document.createElement("dl");
	const addDetail = (label: string, value: string) => {
		const name = document.createElement("dt");
		name.textContent = label;
		const content = document.createElement("dd");
		content.textContent = value;
		details.append(name, content);
	};
	let sql: string | undefined;
	if (hover.kind === "alias") {
		addDetail(aliasLabels[hover.aliasKind], hover.name);
		sql = hover.sql;
	} else {
		const target = hover.kind === "table" ? hover.definition.target : hover.target;
		const kind = hover.kind === "table" ? hover.definition.kind : hover.tableKind;
		addDetail("数据源", connectionName);
		addDetail("数据库", target.database);
		addDetail(kind === "view" ? "视图" : kind === "temporary" ? "临时表" : "表", target.table);
		if (hover.kind === "table") sql = hover.definition.sql;
		else {
			const {column} = hover;
			addDetail("字段", column.name);
			sql = hover.sql;
			if (!sql) {
				addDetail("类型", column.type);
				addDetail("允许 NULL", column.nullable ? "是" : "否");
				if (column.defaultValue !== null) addDetail("默认值", column.defaultValue);
				if (column.extra) addDetail("属性", column.extra);
				if (column.comment) addDetail("备注", column.comment);
			}
		}
	}
	card.append(details);
	if (sql) {
		const pre = document.createElement("pre");
		const code = document.createElement("code");
		code.className = "database-ddl-syntax";
		code.innerHTML = highlightDatabaseDdl(sql);
		pre.append(code);
		card.append(pre);
	}
	return card;
}
