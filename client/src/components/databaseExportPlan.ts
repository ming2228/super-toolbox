import type {DatabaseExportSource} from "../../../shared/databaseManager.ts";
import type {DatabaseExportTarget, ExportColumn} from "../http/databaseExport.ts";

export type Grid = NonNullable<DatabaseExportTarget["grid"]>;
export type Draft = ExportColumn & {filterOn?: boolean; transformOn?: boolean};

// A wildcard contributes one column per name per table. With several wildcards
// only assign a source when every table contributes this name. Never guess a
// boundary between two tables from the relative positions of different names.
function columnOwners(names:string[], layout:DatabaseExportSource[]) {
	const owners: (DatabaseExportSource | undefined)[] = Array(names.length);
	const first = layout.findIndex(p => p.star);
	if (first < 0) return layout.length === names.length ? layout : owners;
	const last = layout.findLastIndex(p => p.star);
	const end = names.length - (layout.length - last - 1);
	if (end - first < last - first + 1) return owners;
	for (let i = 0; i < first; i++) owners[i] = layout[i];
	for (let i = end; i < names.length; i++) owners[i] = layout[last + 1 + i - end];
	const stars = layout.slice(first,last + 1);
	if (!stars.every(p => p.star)) return owners;
	const positions = new Map<string,number[]>();
	for (let i = first; i < end; i++) {
		const indexes = positions.get(names[i]) ?? [];
		indexes.push(i);
		positions.set(names[i],indexes);
	}
	for (const indexes of positions.values()) {
		if (indexes.length === stars.length) indexes.forEach((index,i) => owners[index] = stars[i]);
	}
	return owners;
}

export function defaultExportNames(columns:string[], layout?:DatabaseExportSource[] | null) {
	const owners = columnOwners(columns,layout ?? []);
	const names = columns.map((name,i) => name.trim() || "列" + (i + 1));
	const reserved = new Set<string>();
	const repeated = new Set<string>();
	for (const name of names) {
		if (reserved.has(name)) repeated.add(name);
		reserved.add(name);
	}
	const used = new Set<string>();
	const next = new Map<string,number>();
	return names.map((name,i) => {
		let key = name;
		if (repeated.has(name)) {
			const source = owners[i];
			for (const prefix of [source?.alias,source?.table]) {
				if (!prefix) continue;
				const candidate = prefix + "." + name;
				if (!reserved.has(candidate) && !used.has(candidate)) {
					key = candidate;
					break;
				}
			}
			if (used.has(key)) {
				let n = next.get(name) ?? 2;
				do { key = name + "_" + n++; } while (reserved.has(key) || used.has(key));
				next.set(name,n);
			}
		}
		used.add(key);
		return key;
	});
}

export function moveColumn(columns: Draft[], index: number, to: number) {
	const from = columns.findIndex(column => column.index === index);
	if (from < 0 || from === to || to < 0 || to >= columns.length) return columns;
	const next = columns.slice();
	next.splice(to, 0, ...next.splice(from, 1));
	return next;
}

export function exportColumns(grid: Grid, draft: Draft[]) {
	const names = new Set<string>();
	const duplicates = new Set<string>();
	const columns = draft.map(({index, alias, selected, filter, transform, filterOn, transformOn}) => {
		const name = alias.trim() || grid.columns[index].alias.trim() || "列" + (index + 1);
		if (selected) {
			if (names.has(name)) duplicates.add(name);
			names.add(name);
		}
		return {
			index, selected, alias: name,
			filter: filterOn === false ? undefined : filter,
			transform: !selected || transformOn === false ? undefined : transform
		};
	});
	const error = !names.size ? "请至少选择一个导出字段" : duplicates.size ? "导出名称重复，请修改名称" : undefined;
	return {columns, duplicates, error};
}
