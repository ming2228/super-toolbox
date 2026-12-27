import {useEffect, useLayoutEffect, useMemo, useRef, useState} from "react";
import {Dropdown, Table, Typography, type TableColumnType} from "antd";
import {databaseCellSingleLine, databaseCellText} from "./databaseColumnFilter.tsx";
import type {PreviewRow} from "./databasePreview.ts";
import DatabaseCellPreview, {type LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import {useDatabaseGridEdits} from "./useDatabaseGridEdits.ts";

export default function DatabaseScriptPreview({rows, name, transform, loadCellText}: {
	rows:PreviewRow[]; name:string; transform:boolean; loadCellText:LoadDatabaseCellText
}) {
	const host = useRef<HTMLDivElement>(null);
	const [size,setSize] = useState({width:480,height:260});
	const data = useMemo(() => rows.map(row => ({
		number:row.number, cells:transform ? [row.original,row.converted ?? null] : [row.original]
	})),[rows,transform]);
	type Row = typeof data[number];
	const [expanded,setExpanded] = useState<{row:Row;column:number}>();
	const grid = useDatabaseGridEdits({gridRef:host, rows:data, dataSource:data, page:1, busy:false,
		loadCellText, displayValue:() => undefined, localCopy:true});
	const {menu,setMenu} = grid;
	useLayoutEffect(() => setExpanded(undefined),[data]);
	useEffect(() => {
		if (!expanded && !menu) return;
		const outside = (event:PointerEvent) => {
			const el = event.target instanceof Element ? event.target : null;
			if (el?.closest(".database-preview-context")) return;
			setMenu(undefined);
			if (!el?.closest(".database-script-preview .database-value-cell")) setExpanded(undefined);
		};
		const escape = (event:KeyboardEvent) => {
			if (event.key !== "Escape" || event.isComposing) return;
			event.preventDefault();
			event.stopPropagation();
			setMenu(undefined);
			setExpanded(undefined);
			host.current?.focus({preventScroll:true});
		};
		document.addEventListener("pointerdown",outside,true);
		document.addEventListener("keydown",escape,true);
		return () => {
			document.removeEventListener("pointerdown",outside,true);
			document.removeEventListener("keydown",escape,true);
		};
	},[expanded,menu,setMenu]);
	useLayoutEffect(() => {
		const node = host.current!;
		const observer = new ResizeObserver(() => {
			const header = node.querySelector(".ant-table-header")?.clientHeight ?? 40;
			const width = Math.max(node.clientWidth - 2, 240);
			const height = Math.max(node.clientHeight - header - 2, 60);
			setSize(prev => prev.width === width && prev.height === height ? prev : {width,height});
		});
		observer.observe(node);
		const header = node.querySelector(".ant-table-header");
		if (header) observer.observe(header);
		return () => observer.disconnect();
	},[]);
	const gutter = Math.max(60, String(rows.at(-1)?.number ?? 0).length * 9 + 22);
	const remaining = size.width - gutter;
	const isOpen = (row:Row,column:number) => expanded?.row === row && expanded.column === column;
	const valueColumn = (column:number,title:string,width:number):TableColumnType<Row> => ({
		title,key:column,width,
		onCell:row => {
			const address = {row,column};
			const selected = grid.includes(address);
			return {
				role:"cell", "aria-selected":selected,
				className:["database-value-cell",selected && "database-cell-selected",
					grid.hasFocusCell(address) && "database-cell-focused",isOpen(row,column) && "database-cell-inline-active"].filter(Boolean).join(" "),
				onClick:event => {
					if (event.target instanceof Element && event.target.closest(".database-cell-preview")) return;
					setExpanded(undefined);
					grid.select(address,event.shiftKey);
				},
				onDoubleClick:() => {
					if (isOpen(row,column)) return;
					grid.select(address,false);
					setExpanded(address);
				},
				onContextMenu:event => {
					event.preventDefault();
					setExpanded(undefined);
					grid.openMenu(address,{x:event.clientX,y:event.clientY});
				},
			};
		},
		render:(_,row) => {
			const value = row.cells[column];
			if (isOpen(row,column)) return <DatabaseCellPreview value={value} loadText={loadCellText} />;
			return <span className="database-script-value" title="双击展开内容">{value === null || value === "" ?
				<Typography.Text type="secondary">{value === null ? "NULL" : "（空字符串）"}</Typography.Text> :
				databaseCellSingleLine(databaseCellText(value))}</span>;
		}
	});
	const columns:TableColumnType<Row>[] = [
		{key:"number",dataIndex:"number",title:"行号",align:"right",width:gutter,fixed:"left",className:"database-row-number"},
		valueColumn(0,transform ? "原始值" : name, transform ? Math.floor(remaining/2) : remaining)
	];
	if (transform) columns.push(valueColumn(1,"转换结果",Math.ceil(remaining/2)));
	return <div className="database-script-preview database-grid" ref={host} tabIndex={0} role="region" aria-label="脚本数据预览"
		onCopy={event => {
			const target = event.target;
			if (target instanceof HTMLTextAreaElement && target.selectionStart === target.selectionEnd) {
				event.preventDefault();
				event.clipboardData.setData("text/plain",target.value);
			} else grid.onCopy(event);
		}}>
		<Table<Row> rowKey="number" virtual size="small" bordered pagination={false} columns={columns}
			dataSource={data} scroll={{x:size.width,y:size.height}} locale={{emptyText:"暂无数据"}} />
		{menu && <Dropdown open trigger={[]} rootClassName="database-preview-context" placement="bottomLeft"
			menu={{items:grid.menuItems.filter(item => item.key === "copy"),onClick:({key}) => grid.onMenuClick(key)}}>
			<span className="database-grid-menu-anchor" style={{left:menu.x,top:menu.y}} />
		</Dropdown>}
	</div>;
}
