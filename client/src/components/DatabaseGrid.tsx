import {useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Key} from "react";
import {ConfigProvider, Table, theme, type TableColumnType, type TableProps, type TableRef} from "antd";
import type {DatabaseCell, DatabaseCellEdit} from "../../../shared/databaseManager.ts";
import DatabaseGridToolbar, {type DatabaseGridEditing} from "./DatabaseGridToolbar.tsx";
import DatabaseCellPreview, {type LoadDatabaseCellText} from "./DatabaseCellPreview.tsx";
import {databaseCellFilterKey, databaseCellSingleLine, databaseCellText, databaseColumnFilter} from "./databaseColumnFilter.tsx";

const horizontalScrollbarHeight = 8;
const columnSampleSize = 32;
const databaseTableTheme = {components: {Table: {headerBorderRadius: 0}}};

export type DatabaseGridColumn<Row> = TableColumnType<Row> & {filterName?: string; primaryKey?: boolean};

export default function DatabaseGrid<Row extends {cells: DatabaseCell[]; editId?: string}>({columns, dataSource, page, loadCellText, editing, exportName, ...props}: Omit<TableProps<Row>, "columns"> & {
	columns: DatabaseGridColumn<Row>[];
	page: number;
	loadCellText: LoadDatabaseCellText;
	editing?: DatabaseGridEditing;
	exportName: string;
}) {
	const gridRef = useRef<HTMLDivElement>(null);
	const tableRef = useRef<TableRef>(null);
	const [viewport, setViewport] = useState({width: 0, height: 160, header: 38});
	const [filters, setFilters] = useState<ReadonlyMap<Key, ReadonlySet<string>>>(() => new Map());
	const [expanded, setExpanded] = useState<{row: Row; column: number}>();
	const [value, setValue] = useState<string>();
	const [editBusy, setEditBusy] = useState(false);
	const expandedEditId = expanded?.row.editId;
	const editSession = editing?.session;
	const canEditExpanded = expanded !== undefined && editing?.canEdit(expanded.column);
	const draft = useMemo<DatabaseCellEdit | undefined>(() => editSession && expanded && expandedEditId && value !== undefined && canEditExpanded
		? {session: editSession, editId: expandedEditId, column: expanded.column, value} : undefined,
		[expanded, expandedEditId, value, editSession, canEditExpanded]);
	const isBusy = editBusy || (typeof props.loading === "boolean" ? props.loading : props.loading?.spinning === true);
	const {token: {fontSize, fontFamily, fontWeightStrong}} = theme.useToken();

	const filteredRows = useMemo(() => {
		const active = columns.flatMap((column, index) => {
			const values = filters.get(column.key ?? index);
			return column.filterName !== undefined && values ? [{index, values}] : [];
		});
		return active.length ? dataSource?.filter(({cells}) =>
			active.every(({index, values}) => values.has(databaseCellFilterKey(cells[index])))) : dataSource;
	}, [columns, dataSource, filters]);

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
			const keyBadgeWidth = column.primaryKey ? measure("PK") + 5 : 0;
			const headerWidth = measure(heading) + headerPadding + keyBadgeWidth;
			const width = Math.ceil(Math.max(84, headerWidth, Math.min(290, contentWidth) + 16));
			return {...column, width};
		});
	}, [columns, dataSource, fontFamily, fontSize, fontWeightStrong]);
	const filterColumns = useMemo(() => sizedColumns.map<TableColumnType<Row>>((column, index) => {
		const {filterName, primaryKey, ...definition} = column;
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
				const isExpanded = expanded && expanded.row === row && expanded.column === index;
				return {
					...original,
					className: isExpanded ? [original.className, "database-cell-inline-active"].filter(Boolean).join(" ") : original.className,
					onDoubleClick: (event) => {
						original.onDoubleClick?.(event);
						if (!event.defaultPrevented && !isBusy && !isExpanded) setExpanded({row, column: index});
					},
				};
			},
			render: (cell, row, rowIndex) => expanded && expanded.row === row && expanded.column === index
				? <DatabaseCellPreview value={row.cells[index] ?? null} loadText={loadCellText} draft={value} busy={isBusy}
					onDraft={row.editId && editing?.canEdit(index) ? setValue : undefined} />
				: definition.render ? definition.render(cell, row, rowIndex) : cell,
		};
	}), [sizedColumns, dataSource, filters, expanded, loadCellText, editing, value, isBusy]);
	const tableWidth = Math.max(viewport.width, sizedColumns.reduce((width, column) => width + column.width, 0), 1);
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

	useLayoutEffect(() => {
		setValue(undefined);
	}, [expanded]);

	useEffect(() => {
		if (!expanded || editBusy) return;
		const closeOnOutside = (event: PointerEvent) => {
			const target = event.target instanceof Element ? event.target : null;
			if (target?.closest(".database-cell-edit-controls")) return;
			const cell = target?.closest(".database-cell-inline-active");
			if (!cell || !gridRef.current?.contains(cell)) setExpanded(undefined);
		};
		const closeOnEscape = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !document.querySelector(".database-cell-edit-controls .ant-modal[role='dialog']")) setExpanded(undefined);
		};
		document.addEventListener("pointerdown", closeOnOutside, true);
		document.addEventListener("keydown", closeOnEscape, true);
		return () => {
			document.removeEventListener("pointerdown", closeOnOutside, true);
			document.removeEventListener("keydown", closeOnEscape, true);
		};
	}, [expanded, editBusy]);

	return <>
		<DatabaseGridToolbar editing={editing && {...editing, onApplied: (input, result) => {
			setExpanded(undefined);
			editing.onApplied(input, result);
		}, onBusyChange: (busy) => {
			setEditBusy(busy);
			editing.onBusyChange?.(busy);
		}}} draft={draft} gridBusy={isBusy} exportName={`${exportName}-第${page}页.json`} loadCellText={loadCellText}
			columns={columns.flatMap(({filterName}) => filterName === undefined ? [] : [filterName])}
			rows={filteredRows?.map(({cells}) => cells) ?? []} />
		<div ref={gridRef} className={hasHorizontalScroll ? "database-grid database-grid-wide" : "database-grid"}
		style={{"--database-grid-body-height": `${bodyHeight}px`, "--database-grid-scrollbar-height": `${horizontalScrollbarHeight}px`} as CSSProperties}>
		<ConfigProvider theme={databaseTableTheme}>
			<Table<Row> {...props} ref={tableRef} columns={filterColumns} dataSource={filteredRows} virtual bordered size="small" pagination={false}
				onRow={(row, index) => ({role: "row", ...props.onRow?.(row, index)})} scroll={{x: tableWidth, y: bodyHeight}} />
		</ConfigProvider>
		</div>
	</>;
}
