import {useEffect, useRef, type RefObject} from "react";
import "./ContinuousTable.css";

// Keep the library's cells and event handlers intact. A table header belongs to
// one editor (including its sort action), so the shared header is labels only.
export default function ContinuousTable({scroll}: {scroll: RefObject<HTMLDivElement | null>}) {
	const header = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const viewport = scroll.current!;
		const row = header.current!;
		const columns = new Map<string, number>();
		const syncScroll = () => {row.scrollLeft = viewport.scrollLeft;};
		// Exclude any space taken by a non-overlay vertical scrollbar.
		const resize = new ResizeObserver(() => {
			row.style.width = viewport.clientWidth + "px";
			syncScroll();
		});
		resize.observe(viewport);

		function position(cell: HTMLTableCellElement) {
			// data-path is a URI-encoded JSON Pointer. Strip just the row index.
			// Unlike the displayed name this preserves long paths and distinguishes
			// the scalar column from an object property named "values".
			const path = cell.dataset.path!.replace(/^%2F\d+/i,"");
			let column = columns.get(path);
			if (column === undefined) {
				const label = cell.closest("table")?.rows[0]?.cells[cell.cellIndex]?.querySelector<HTMLButtonElement>(".jse-column-header");
				if (!label) return;
				column = columns.size + 2;
				columns.set(path,column);
				const name = document.createElement("span");
				name.textContent = name.title = label.title.replace(/ \(点击根据该列排序\)$/,"");
				row.append(name);
			}
			const placement = String(column);
			if (cell.style.gridColumnStart !== placement) cell.style.gridColumnStart = placement;
		}

		function scan(node: Element) {
			if (node.matches("td.jse-table-cell[data-path]")) position(node as HTMLTableCellElement);
			else node.querySelectorAll<HTMLTableCellElement>("td.jse-table-cell[data-path]").forEach(position);
		}

		const observer = new MutationObserver(records => {
			const count = columns.size;
			for (const record of records) {
				if (record.type === "attributes") scan(record.target as Element);
				else record.addedNodes.forEach(node => {if (node instanceof Element) scan(node);});
			}
			if (count !== columns.size) {
				viewport.style.setProperty("--table-columns",String(columns.size));
				syncScroll();
			}
		});
		scan(viewport);
		viewport.style.setProperty("--table-columns",String(columns.size));
		syncScroll();
		observer.observe(viewport,{childList:true,subtree:true,attributes:true,attributeFilter:["data-path"]});
		viewport.addEventListener("scroll",syncScroll);
		return () => {
			resize.disconnect();
			observer.disconnect();
			viewport.removeEventListener("scroll",syncScroll);
			viewport.style.removeProperty("--table-columns");
			row.replaceChildren();
		};
	},[scroll]);
	return <div ref={header} className="continuous-table-header"/>;
}
