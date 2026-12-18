import {useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Key} from "react";
import {ConfigProvider, Dropdown, Table, Typography, theme, type TableColumnType, type TableProps, type TableRef} from "antd";
import {useDatabaseRowActions, type DatabaseRowActions} from "./DatabaseRowActions.tsx";
import type {DatabaseRow, DatabaseRowSource} from "../../../shared/databaseManager.ts";
import DatabaseGridToolbar, {type DatabaseGridEditing, type DatabaseGridRefresh} from "./DatabaseGridToolbar.tsx";
import DatabaseCellPreview, {type LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import {useDatabaseGridEdits, type GridDraftHistoryControl} from "./useDatabaseGridEdits.ts";
import {databaseCellFilterKey, databaseCellSingleLine, databaseCellText, databaseColumnFilter} from "./databaseColumnFilter.tsx";

const horizontalScrollbarHeight = 8;
const columnSampleSize = 32;
const databaseTableTheme = {components: {Table: {headerBorderRadius: 0}}};

export type DatabaseGridColumn<Row> = TableColumnType<Row> & {filterName?: string};

export default function DatabaseGrid<Row extends DatabaseRow>({columns, rowSource, rowActions, dataSource, page, loadCellText, editing, draftHistory, updateDeniedColumns, exportName, refresh, ...props}: Omit<TableProps<Row>, "columns"> & {
	columns: DatabaseGridColumn<Row>[];
	rowSource?: DatabaseRowSource;
	rowActions?: DatabaseRowActions;
	page: number;
	loadCellText: LoadDatabaseCellText;
	editing?: DatabaseGridEditing;
	draftHistory?: GridDraftHistoryControl;
	updateDeniedColumns?: readonly number[];
	exportName: string;
	refresh: DatabaseGridRefresh;
}) {
	const gridRef = useRef<HTMLDivElement>(null);
	const tableRef = useRef<TableRef>(null);
	const [viewport, setViewport] = useState({width: 0, height: 160, header: 38});
	const [filters, setFilters] = useState<ReadonlyMap<Key, ReadonlySet<string>>>(() => new Map());
	const [expanded, setExpanded] = useState<{row: Row; column: number}>();
	const [editBusy, setEditBusy] = useState(false);
	const isBusy = editBusy || refresh.loading || (typeof props.loading === "boolean" ? props.loading : props.loading?.spinning === true);
	const {token: {fontSize, fontFamily, fontWeightStrong, colorBgContainer, colorFillAlter}} = theme.useToken();

	const filteredRows = useMemo(() => {
		const active = columns.flatMap((column, index) => {
			const values = filters.get(column.key ?? index);
			return column.filterName !== undefined && values ? [{index, values}] : [];
		});
		return active.length ? dataSource?.filter(({cells}) =>
			active.every(({index, values}) => values.has(databaseCellFilterKey(cells[index])))) : dataSource;
	}, [columns, dataSource, filters]);

	const editGrid = useDatabaseGridEdits({gridRef, rows: filteredRows, dataSource, page, editing, busy: isBusy, loadCellText, draftHistory, updateDeniedColumns});

	const {column: actionColumn, editor} = useDatabaseRowActions<Row>(rowSource, rowActions, isBusy || Boolean(editGrid.draft), updateDeniedColumns);
	const schema = rowSource?.schema;
	const sizedColumns = useMemo(() => {
		const context = document.createElement("canvas").getContext("2d");
		const bodyFont = `${fontSize}px ${fontFamily}`;
		const headerFont = `${fontWeightStrong} ${bodyFont}`;
		const measure = (text: string) => context?.measureText(text).width ?? text.length * fontSize;
		const rows = dataSource ?? [];
		const sampleStep = Math.max(1, Math.ceil(rows.length / columnSampleSize));
		return columns.map((column, index) => {
			if (typeof column.width === "number") return {...column, width: column.width};

			const heading = column.filterName ?? (typeof column.title === "string" ? column.title : String(column.key ?? ""));
			if (context) context.font = bodyFont;
			let contentWidth = 0;
			for (let row = 0; row < rows.length && contentWidth < 290; row += sampleStep) {
				const text = databaseCellSingleLine(databaseCellText(rows[row]?.cells[index]));
				contentWidth = Math.max(contentWidth, measure(text.slice(0, 120)));
			}
			if (context) context.font = headerFont;
			const headerPadding = column.filterName === undefined ? 18 : 44;
			const primaryKey = schema?.primaryKey.includes(schema.columns[index]?.name);
			const keyBadgeWidth = primaryKey ? measure("PK") + 5 : 0;
			const headerWidth = measure(heading) + headerPadding + keyBadgeWidth;
			const width = Math.ceil(Math.max(84, headerWidth, Math.min(290, contentWidth) + 16));
			return {...column, width, title: primaryKey && typeof column.title !== "function"
				? <span><small className="database-pk">PK</small>{column.title}</span> : column.title};
		});
	}, [columns, schema, dataSource, fontFamily, fontSize, fontWeightStrong]);
	const filterColumns = useMemo(() => sizedColumns.map<TableColumnType<Row>>((column, index) => {
		const {filterName, ...definition} = column;
		const getCellProps: NonNullable<typeof column.onCell> = (row, rowIndex) => ({
			role: "cell", ...definition.onCell?.(row, rowIndex),
		});
		if (filterName === undefined) return {...definition, onCell: getCellProps};
		const key = column.key ?? index;
		return {...definition, ...databaseColumnFilter<Row>({
			name: filterName || `列 ${index + 1}`, index, rows: dataSource ?? [], selected: filters.get(key),
			onApply: (values) => setFilters((previous) => {
				if (!values && !previous.has(key)) return previous;
				const next = new Map(previous);
				if (values) next.set(key, values);
				else next.delete(key);
				return next;
			}),
		}),

			onCell: (row, rowIndex) => {
				const original = getCellProps(row, rowIndex);
				const address = {row, column: index};
				const isExpanded = expanded?.row === row && expanded.column === index;
				const isSelected = editGrid.includes(address);
				const isFocused = editGrid.hasFocusCell(address);
				return {
					...original,
					"aria-selected": isSelected,
					className: [original.className, "database-value-cell", isExpanded && "database-cell-inline-active",
						isSelected && "database-cell-selected", isFocused && "database-cell-focused",
						editGrid.valueAt(address) !== undefined && "database-cell-edited"].filter(Boolean).join(" "),
					onClick: (event) => {
						original.onClick?.(event);
						const target = event.target instanceof Element ? event.target : null;
						if (event.defaultPrevented || isBusy || target?.closest(".database-cell-preview")) return;
						setExpanded(undefined);
						editGrid.select(address, event.shiftKey);
					},
					onContextMenu: (event) => {
						original.onContextMenu?.(event);
						if (event.defaultPrevented) return;
						event.preventDefault();
						setExpanded(undefined);
						editGrid.openMenu(address, {x: event.clientX, y: event.clientY});
					},
					onDoubleClick: (event) => {
						original.onDoubleClick?.(event);
						if (!event.defaultPrevented && !isBusy && !isExpanded) setExpanded(address);
					},
				};
			},
			render: (cell, row, rowIndex) => {
				const address = {row, column: index};
				const draft = editGrid.valueAt(address);
				const columnType = editGrid.columnAt(address);
				if (expanded?.row === row && expanded.column === index) {
					return <DatabaseCellPreview value={row.cells[index] ?? null} loadText={loadCellText} draft={draft} busy={isBusy}
						updateDenied={updateDeniedColumns?.includes(index)}
						columnType={columnType} onDraft={columnType ? (value) => editGrid.stage([{...address, value}]) : undefined} />;
				}
				if (draft === null) return <Typography.Text type="secondary">NULL</Typography.Text>;
				if (draft !== undefined) return <span className="database-cell">{databaseCellSingleLine(draft)}</span>;
				return definition.render ? definition.render(cell, row, rowIndex) : cell;
			},
		};
	}), [sizedColumns, dataSource, filters, expanded, loadCellText, editGrid, isBusy, updateDeniedColumns]);
	const tableColumns = actionColumn ? [...filterColumns, actionColumn] : filterColumns;
	const tableWidth = Math.max(viewport.width, sizedColumns.reduce((width, column) => width + column.width, Number(actionColumn?.width ?? 0)), 1);
	const hasHorizontalScroll = tableWidth > viewport.width;
	const bodyHeight = Math.max(1, viewport.height - viewport.header - (hasHorizontalScroll ? horizontalScrollbarHeight : 0));

	useLayoutEffect(() => {
		const grid = gridRef.current;
		if (!grid) return;
		const header = grid.querySelector<HTMLElement>(".ant-table-header");
		const measure = () => {
			if (!grid.clientHeight || !grid.clientWidth) return;
			const next = {width: grid.clientWidth, height: grid.clientHeight, header: header?.offsetHeight ?? 38};
			setViewport((previous) => previous.width === next.width && previous.height === next.height &&
				previous.header === next.header ? previous : next);
		};
		const observer = new ResizeObserver(measure);
		observer.observe(grid);
		if (header) observer.observe(header);
		measure();
		return () => observer.disconnect();
	}, []);

	useLayoutEffect(() => {
		tableRef.current?.scrollTo({top: 0});
	}, [page, filters]);

	useLayoutEffect(() => {
		setExpanded(undefined);
	}, [page, dataSource, filters]);

	const {menu, setMenu} = editGrid;
	useEffect(() => {
		if ((!expanded && !menu) || editBusy) return;
		const closeOnOutside = (event: PointerEvent) => {
			const target = event.target instanceof Element ? event.target : null;
			if (target?.closest(".database-grid-context")) return;
			if (menu) setMenu(undefined);
			if (target?.closest(".database-cell-edit-controls, .database-value-cell")) return;
			setExpanded(undefined);
		};
		const closeOnEscape = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || document.querySelector(".database-cell-edit-controls .ant-modal[role='dialog']")) return;
			setMenu(undefined);
			setExpanded(undefined);
			if (event.target instanceof Node && gridRef.current?.contains(event.target)) gridRef.current.focus({preventScroll: true});
		};
		document.addEventListener("pointerdown", closeOnOutside, true);
		document.addEventListener("keydown", closeOnEscape, true);
		return () => {
			document.removeEventListener("pointerdown", closeOnOutside, true);
			document.removeEventListener("keydown", closeOnEscape, true);
		};
	}, [expanded, editBusy, menu, setMenu]);

	const clearEdits = () => {
		setExpanded(undefined);
		editGrid.clearDrafts();
	};

	return <>
		{editor}
		<DatabaseGridToolbar editing={editing && {...editing, onApplied: (result) => {
			clearEdits();
			editing.onApplied(result);
		}, onBusyChange: (busy) => {
			setEditBusy(busy);
			editing.onBusyChange?.(busy);
		}}} draft={editGrid.draft} gridBusy={isBusy} onDiscard={clearEdits} exportName={`${exportName}-第${page}页.json`} loadCellText={loadCellText} refresh={refresh}
			columns={columns.flatMap(({filterName}) => filterName === undefined ? [] : [filterName])}
			rows={filteredRows?.map(({cells}) => cells) ?? []} />
		<div ref={gridRef} role="region" aria-busy={isBusy} aria-label="数据表格" tabIndex={0}
			onCopy={editGrid.onCopy} onPaste={editGrid.onPaste} onKeyDown={editGrid.onKeyDown}
			className={hasHorizontalScroll ? "database-grid database-grid-wide" : "database-grid"}
			style={{"--database-grid-body-height": `${bodyHeight}px`, "--database-grid-scrollbar-height": `${horizontalScrollbarHeight}px`,
				"--database-grid-row-base": colorBgContainer, "--database-grid-row-tint": colorFillAlter} as CSSProperties}>
		<ConfigProvider theme={databaseTableTheme}>
			<Table<Row> {...props} ref={tableRef} columns={tableColumns} dataSource={filteredRows} virtual bordered size="small" pagination={false}
				rowClassName={(row, index, indent) => [
					typeof props.rowClassName === "function" ? props.rowClassName(row, index, indent) : props.rowClassName,
					editGrid.includesRow(row) && "database-grid-row-highlighted"
				].filter(Boolean).join(" ")}
				onRow={(row, index) => ({role: "row", ...props.onRow?.(row, index)})} scroll={{x: tableWidth, y: bodyHeight}} />
		</ConfigProvider>
			{menu && <Dropdown open trigger={[]} rootClassName="database-grid-context" placement="bottomLeft"
				menu={{items: editGrid.menuItems, onClick: ({key}) => editGrid.onMenuClick(key)}}>
				<span className="database-grid-menu-anchor" style={{left: menu.x, top: menu.y}} />
			</Dropdown>}
		</div>
	</>;
}
