import {useEffect, useState, type RefObject} from "react";

function measureBodyScrollY(container: HTMLElement): number {
	const header =
		container.querySelector<HTMLElement>(".ant-table-header") ??
		container.querySelector<HTMLElement>(".ant-table-thead");
	const headerH = header?.offsetHeight ?? 0;
	const bodyH = container.clientHeight - headerH;
	return bodyH > 64 ? Math.floor(bodyH) : 64;
}

/** 表格区域剩余高度（扣除表头），供 Ant Design Table scroll.y 固定表头 */
export function useEditorTableScrollY(containerRef: RefObject<HTMLElement | null>): number | undefined {
	const [scrollY, setScrollY] = useState<number | undefined>(undefined);

	useEffect(() => {
		const el = containerRef.current;
		if (!el) return;

		const update = () => setScrollY(measureBodyScrollY(el));

		update();
		const ro = new ResizeObserver(update);
		ro.observe(el);

		const mo = new MutationObserver(update);
		mo.observe(el, {childList: true, subtree: true});

		return () => {
			ro.disconnect();
			mo.disconnect();
		};
	}, []);

	return scrollY;
}
