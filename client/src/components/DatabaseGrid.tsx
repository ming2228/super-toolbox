import {useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode} from "react";
import {ConfigProvider, Dropdown, Flex, Table, Typography, theme, type TableColumnType, type TableProps, type TableRef} from "antd";
import {useDatabaseRowActions, type DatabaseRowActions} from "./DatabaseRowActions.tsx";
import type {DatabaseRow, DatabaseRowSource} from "../../../shared/databaseManager.ts";
import DatabaseGridToolbar, {type DatabaseGridEditing, type DatabaseGridRefresh} from "./DatabaseGridToolbar.tsx";
import type {DatabaseExportTarget} from "../http/databaseExport.ts";
import DatabaseCellPreview, {type LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import {useDatabaseGridEdits, type GridDraftHistoryControl} from "./useDatabaseGridEdits.ts";
import {filtersForColumns, type GridMemory} from "./databaseResultMemory.ts";
import {useDatabaseScripts} from "./useDatabaseScripts.tsx";
import {databaseCellFilterKey, databaseCellSingleLine, databaseCellText, databaseColumnFilter} from "./databaseColumnFilter.tsx";
import {defaultExportNames} from "./databaseExportPlan.ts";
import {databaseRowNumber} from "./databasePreview.ts";

const horizontalScrollbarHeight = 8;
const columnSampleSize = 32;
const databaseTableTheme = {components: {Table: {headerBorderRadius: 0}}};

export type DatabaseGridColumn<Row> = TableColumnType<Row> & {filterName?: string; mysqlType?: string};

export default function DatabaseGrid<Row extends DatabaseRow>({memory, columns, rowSource, rowActions, dataSource, page, pager, resultCount, loadCellText, editing, draftHistory, updateDeniedColumns, exportTarget, refresh, ...props}: Omit<TableProps<Row>, "columns"> & {
	memory?: GridMemory;
	columns: DatabaseGridColumn<Row>[];
	rowSource?: DatabaseRowSource;
	rowActions?: DatabaseRowActions;
	page: number;
	pager?: ReactNode;
	resultCount?: number;
	loadCellText: LoadDatabaseCellText;
	editing?: DatabaseGridEditing;
	draftHistory?: GridDraftHistoryControl;
	updateDeniedColumns?: readonly number[];
	exportTarget?: DatabaseExportTarget;
	refresh: DatabaseGridRefresh;
}) {
	const gridRef = useRef<HTMLDivElement>(null);
	const tableRef = useRef<TableRef>(null);
	const [viewport, setViewport] = useState({width: 0, height: 160, header: 38});
	const [savedFilters, setFilters] = useState(() => filtersForColumns(columns, memory?.filters));
	const filterState = useMemo(() => filtersForColumns(columns, savedFilters), [columns, savedFilters]);
	const filters = filterState.values;
	useLayoutEffect(() => {
		if (savedFilters !== filterState) setFilters(filterState);
		if (memory) memory.filters = filterState;
	}, [memory, savedFilters, filterState]);
	const [expanded, setExpanded] = useState<{row: Row; column: number}>();
	const [editBusy, setEditBusy] = useState(false);
	const candidates = useMemo(() => {
		const active = columns.flatMap((column, index) => {
			const values = filters.get(column.key ?? index);
			return column.filterName !== undefined && values ? [{index, values}] : [];
		});
		return active.length ? dataSource?.filter(({cells}) =>
			active.every(({index, values}) => values.has(databaseCellFilterKey(cells[index])))) : dataSource;
	}, [columns, dataSource, filters]);
	const scripts = useDatabaseScripts(dataSource, columns, page, candidates, loadCellText, memory);
	const isBusy = editBusy || scripts.busy || Boolean(scripts.dialog) || refresh.loading ||
		(typeof props.loading === "boolean" ? props.loading : props.loading?.spinning === true);
	const showFilterCounts = !scripts.busy && Boolean(filters.size || scripts.filtered.length);
	const pageCount = dataSource?.length ?? 0;
	const filteredRows = scripts.rows;
	const visibleCount = filteredRows?.length ?? 0;
	const counts = [
		...(resultCount === undefined ? [] : [`共 ${resultCount.toLocaleString()} 行`]),
		`本页 ${pageCount.toLocaleString()} 行`,
		...(showFilterCounts ? [`显示 ${visibleCount.toLocaleString()} 行`, `已过滤 ${(pageCount - visibleCount).toLocaleString()} 行`] : []),
	];
	// The SQL preview references its exact draft object. Keep column permissions
	// stable when the containing workspace re-renders while the preview loads.
	const deniedKey = [...(updateDeniedColumns ?? []), ...scripts.transformed].join(",");
	const denied = useMemo(() => deniedKey ? deniedKey.split(",").map(Number) : undefined, [deniedKey]);
	const {token: {fontSize, fontFamily, fontWeightStrong, colorBgContainer, colorFillAlter}} = theme.useToken();

	// Never replace cells in a database row. Keys, drafts and UPDATE predicates all use the originals.
	const editGrid = useDatabaseGridEdits({gridRef, rows: filteredRows, dataSource, page, editing, busy: isBusy,
		loadCellText, draftHistory, updateDeniedColumns: denied, displayValue: scripts.value});

	const {column: actionColumn, editor} = useDatabaseRowActions<Row>(rowSource, rowActions, isBusy || Boolean(editGrid.draft), denied);
	const schema = rowSource?.schema;
	const maxRowNumber = dataSource?.length ? String(databaseRowNumber(page, dataSource.length - 1)) : "";
	const {sizedColumns, numberWidth} = useMemo(() => {
		const context = document.createElement("canvas").getContext("2d");
		const bodyFont = `${fontSize}px ${fontFamily}`;
		const headerFont = `${fontWeightStrong} ${bodyFont}`;
		const measure = (text: string) => context?.measureText(text).width ?? text.length * fontSize;
		const rows = scripts.rows ?? [];
		const sampleStep = Math.max(1, Math.ceil(rows.length / columnSampleSize));
		if (context) context.font = headerFont;
		const numberHeader = measure("行号");
		if (context) context.font = bodyFont;
		const numberWidth = Math.ceil(Math.max(numberHeader, measure(maxRowNumber)) + 18);
		const sizedColumns = columns.map((column, index) => {
			if (typeof column.width === "number") return {...column, width: column.width};

			const heading = column.filterName ?? (typeof column.title === "string" ? column.title : String(column.key ?? ""));
			if (context) context.font = bodyFont;
			let contentWidth = 0;
			for (let row = 0; row < rows.length && contentWidth < 290; row += sampleStep) {
				const display = scripts.value(rows[row], index);
				const text = databaseCellSingleLine(databaseCellText(display === undefined ? rows[row].cells[index] : display));
				contentWidth = Math.max(contentWidth, measure(text.slice(0, 120)));
			}
			if (context) context.font = headerFont;
			const headerPadding = column.filterName === undefined ? 18 : 44;
			const primaryKey = schema?.primaryKey.includes(schema.columns[index]?.name);
			const keyBadgeWidth = primaryKey ? measure("PK") + 5 : 0;
			const scriptWidth = (scripts.transformed.includes(index) ? 16 : 0) + (scripts.filtered.includes(index) ? 16 : 0);
			const headerWidth = measure(heading) + headerPadding + keyBadgeWidth + scriptWidth;
			const width = Math.ceil(Math.max(84, headerWidth, Math.min(290, contentWidth) + 16));
			return {...column, width, title: primaryKey && typeof column.title !== "function"
				? <span><small className="database-pk">PK</small>{column.title}</span> : column.title};
		});
		return {sizedColumns, numberWidth};
	}, [maxRowNumber, columns, schema, scripts.rows, scripts.value, scripts.filtered, scripts.transformed, fontFamily, fontSize, fontWeightStrong]);
	const filterColumns = useMemo(() => sizedColumns.map<TableColumnType<Row>>((column, index) => {
		const {filterName, mysqlType: _mysqlType, ...definition} = column;
		const getCellProps: NonNullable<typeof column.onCell> = (row, rowIndex) => ({
			role: "cell", ...definition.onCell?.(row, rowIndex),
		});
		if (filterName === undefined) return {...definition, onCell: getCellProps};
		const key = column.key ?? index;
		return {...definition, ...databaseColumnFilter<Row>({
			name: filterName || `列 ${index + 1}`, index, rows: dataSource ?? [], selected: filters.get(key),
			scriptFilter: scripts.filtered.includes(index), transformed: scripts.transformed.includes(index),
			scriptsDisabled: isBusy || Boolean(editGrid.draft), hasDraft: Boolean(editGrid.draft),
			onScript: (mode, clear) => {
				if (isBusy || editGrid.draft) return;
				setExpanded(undefined);
				if (clear) scripts.clear(index, mode);
				else scripts.open(index, mode);
			},
			onApply: (values) => setFilters((previous) => {
				if (previous.signature !== filterState.signature || (!values && !previous.values.has(key))) return previous;
				const next = new Map(previous.values);
				if (values) next.set(key, values);
				else next.delete(key);
				return {...previous, values: next};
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
				const display = scripts.value(row, index);
				const draft = display === undefined ? editGrid.valueAt(address) : undefined;
				const columnType = editGrid.columnAt(address);
				if (expanded?.row === row && expanded.column === index) {
					return <DatabaseCellPreview value={display === undefined ? row.cells[index] ?? null : display} loadText={loadCellText} draft={draft} busy={isBusy}
						updateDenied={denied?.includes(index)}
						columnType={columnType} onDraft={columnType ? (value) => editGrid.stage([{...address, value}]) : undefined} />;
				}
				if (display !== undefined) return <span className="database-cell" title={`原始值 · ${databaseCellText(row.cells[index])}`}>
					{display === null ? <Typography.Text type="secondary">NULL</Typography.Text> : databaseCellSingleLine(display)}
				</span>;
				if (draft === null) return <Typography.Text type="secondary">NULL</Typography.Text>;
				if (draft !== undefined) return <span className="database-cell">{databaseCellSingleLine(draft)}</span>;
				return definition.render ? definition.render(cell, row, rowIndex) : cell;
			},
		};
	}), [sizedColumns, dataSource, filters, filterState.signature, expanded, loadCellText, editGrid, isBusy, denied, scripts]);
	// Keep the display-only column outside the data indexes used for drafts and filters.
	const numbers = useMemo(() => new Map(dataSource?.map((row,i) => [row,databaseRowNumber(page,i)])),[dataSource,page]);
	const numberColumn: TableColumnType<Row> = {
		key:-1, title:"行号", fixed:"left", width:numberWidth, align:"right",
		className:"database-row-number", render:(_,row) => numbers.get(row)
	};
	// Ant's virtual table otherwise stretches fixed columns along with the data.
	const fixedWidth = numberWidth + Number(actionColumn?.width ?? 0);
	const dataWidth = sizedColumns.reduce((sum, column) => sum + column.width, 0);
	const available = viewport.width - fixedWidth;
	const hasHorizontalScroll = dataWidth > available;
	const tableWidth = Math.max(viewport.width, fixedWidth + dataWidth);
	let edge = 0;
	let used = 0;
	const fields = dataWidth && dataWidth < available ? filterColumns.map((column, index) => {
		edge += sizedColumns[index].width;
		const right = Math.round(edge * available / dataWidth);
		const width = right - used;
		used = right;
		return {...column, width};
	}) : filterColumns;
	const tableColumns = [numberColumn, ...fields, ...(actionColumn ? [actionColumn] : [])];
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
	}, [page, filters, scripts.rows]);

	useLayoutEffect(() => {
		setExpanded(undefined);
	}, [page, dataSource, filters, scripts.rows]);

	const {menu, setMenu} = editGrid;
	useEffect(() => {
		if ((!expanded && !menu) || editBusy) return;
		const closeOnOutside = (event: PointerEvent) => {
			const target = event.target instanceof Element ? event.target : null;
			if (target?.closest(".database-grid-context")) return;
			if (menu) setMenu(undefined);
			if (target?.closest(".database-cell-edit-controls, .database-value-cell")) return;
			if (target?.closest(".database-filter") && gridRef.current?.closest(".database-table-workspace")?.contains(target)) return;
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
		{scripts.dialog}
		{editor}
		<DatabaseGridToolbar editing={editing && {...editing, onApplied: (result) => {
			clearEdits();
			editing.onApplied(result);
		}, onBusyChange: (busy) => {
			setEditBusy(busy);
			editing.onBusyChange?.(busy);
		}}} draft={editGrid.draft} gridBusy={isBusy} onDiscard={clearEdits} refresh={refresh}
			exportTarget={exportTarget && (() => {
				if (!columns.length) return exportTarget;
				const sourceColumns = columns.map(column => column.filterName ?? "");
				const aliases = defaultExportNames(sourceColumns, exportTarget.exportLayout);
				const rules = new Map(scripts.rules.map(({index, mode, language, code, typed}) =>
					[mode + index, {index, mode, language, code, typed}]));
				return {...exportTarget, grid: {
					fields: scripts.fields, rows: dataSource ?? [], page, loadCellText,
					sourceColumns,
					columns: scripts.fields.map((_, index) => ({
						index, alias: aliases[index], selected: true,
						filter: rules.get("filter" + index), transform: rules.get("transform" + index)
					}))
				}};
			})} />
		<div ref={gridRef} role="region" aria-busy={isBusy} aria-label="数据表格" tabIndex={0}
			onCopy={editGrid.onCopy} onPaste={editGrid.onPaste} onKeyDown={editGrid.onKeyDown}
			className={hasHorizontalScroll ? "database-grid database-grid-wide" : "database-grid"}
			style={{"--database-grid-body-height": `${bodyHeight}px`, "--database-grid-scrollbar-height": `${horizontalScrollbarHeight}px`,
				"--database-grid-row-base": colorBgContainer, "--database-grid-row-tint": colorFillAlter} as CSSProperties}>
		<ConfigProvider theme={databaseTableTheme}>
			<Table<Row> {...props} loading={scripts.busy || props.loading} ref={tableRef} columns={tableColumns} dataSource={filteredRows} virtual bordered size="small" pagination={false}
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
		<Flex className="database-table-footer database-query-pagination" align="center" justify="space-between" gap={8} wrap>
			<Typography.Text type="secondary" role="status">
				{counts.map((text, index) => <span key={index} style={{whiteSpace:"nowrap"}}>{index > 0 && " · "}{text}</span>)}
			</Typography.Text>
			{pager}
		</Flex>
	</>;
}
