import {useEffect, useRef, useState} from "react";
import {Popover, Spin} from "antd";
import type {DatabaseColumnDdl, DatabaseColumnSource} from "../../../shared/databaseManager.ts";
import manager from "../http/databaseManager.ts";
import {ddlMessage, renderDatabaseSqlHover} from "./databaseSqlHover.ts";

const popupMaxWidth = 560;
const viewportGutter = 12;
type FieldDdlPlacement = "top" | "topLeft" | "topRight";

function fieldDdlPlacement(anchor: HTMLElement): FieldDdlPlacement {
	const {left, right} = anchor.getBoundingClientRect();
	const viewportWidth = anchor.ownerDocument.documentElement.clientWidth;
	const popupWidth = Math.min(popupMaxWidth, viewportWidth - viewportGutter * 2);
	const center = (left + right) / 2;
	if (center + popupWidth / 2 > viewportWidth - viewportGutter) return "topRight";
	if (center - popupWidth / 2 < viewportGutter) return "topLeft";
	return "top";
}

export default function DatabaseFieldDdl({name, connectionId, connectionName, source, session}: {
	name: string; connectionId: string; connectionName: string; source: DatabaseColumnSource; session?: string;
}) {
	const anchor = useRef<HTMLSpanElement>(null);
	const pending = useRef<AbortController | null>(null);
	const [content, setContent] = useState<DatabaseColumnDdl | string>();
	const [placement, setPlacement] = useState<FieldDdlPlacement>();
	const {database, table, column, sourceSession, temporary} = source;
	useEffect(() => () => pending.current?.abort(), [connectionId, database, table, column, session, sourceSession, temporary]);

	const open = async (visible: boolean) => {
		pending.current?.abort();
		pending.current = null;
		const target = anchor.current;
		setPlacement(visible && target ? fieldDdlPlacement(target) : undefined);
		if (!visible || !target) return;
		setContent(undefined);
		const controller = new AbortController();
		pending.current = controller;
		const response = await manager.columnDdl(connectionId, {database, table, column, sourceSession, temporary}, session, controller.signal);
		if (!controller.signal.aborted) setContent(response.success ? response.result : ddlMessage(response.message));
	};
	return <Popover mouseEnterDelay={0.4} open={placement !== undefined} placement={placement} onOpenChange={(visible) => void open(visible)}
		motion={{motionName: ""}} align={{overflow: {shiftX: true, shiftY: true, adjustY: true}}}
		classNames={{root: "database-field-ddl-popover"}}
		styles={{root: {width: `min(${popupMaxWidth}px, calc(100vw - ${viewportGutter * 2}px))`}}}
		content={typeof content === "string" ? content : content
			? <div ref={(node) => {node?.replaceChildren(renderDatabaseSqlHover(content, connectionName));}} />
			: <Spin size="small" aria-label="正在查询 DDL" />}>
		<span ref={anchor}>{name}</span>
	</Popover>;
}
