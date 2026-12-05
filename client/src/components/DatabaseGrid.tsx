import {useLayoutEffect, useRef, useState, type CSSProperties} from "react";
import {Table, type TableProps} from "antd";

export default function DatabaseGrid<Row extends object>({fillHeight, ...props}: TableProps<Row> & {fillHeight?: boolean}) {
	const viewportRef = useRef<HTMLDivElement>(null);
	const scrollbarRef = useRef<HTMLDivElement>(null);
	const [metrics, setMetrics] = useState({bodyHeight: 120, width: 0, viewportWidth: 0, overflow: false});

	useLayoutEffect(() => {
		const viewport = viewportRef.current;
		const scrollbar = scrollbarRef.current;
		const body = viewport?.querySelector<HTMLElement>(".ant-table-body");
		if (!viewport || !scrollbar || !body) return;
		const header = viewport.querySelector<HTMLElement>(".ant-table-header");
		let lastBodyLeft = body.scrollLeft;
		let lastBarLeft = scrollbar.scrollLeft;
		const onBodyScroll = () => {
			if (lastBodyLeft === body.scrollLeft) return;
			lastBodyLeft = body.scrollLeft;
			scrollbar.scrollLeft = lastBodyLeft;
			lastBarLeft = scrollbar.scrollLeft;
		};
		const onBarScroll = () => {
			if (lastBarLeft === scrollbar.scrollLeft) return;
			lastBarLeft = scrollbar.scrollLeft;
			body.scrollLeft = lastBarLeft;
			lastBodyLeft = body.scrollLeft;
		};
		const measure = () => {
			const next = {
				bodyHeight: Math.max(1, viewport.clientHeight - (header?.offsetHeight ?? 38)),
				width: body.scrollWidth,
				viewportWidth: body.clientWidth,
				overflow: body.scrollWidth > body.clientWidth
			};
			setMetrics((previous) => previous.bodyHeight === next.bodyHeight && previous.width === next.width && previous.viewportWidth === next.viewportWidth &&
				previous.overflow === next.overflow ? previous : next);
			onBodyScroll();
		};
		const observer = new ResizeObserver(measure);
		observer.observe(viewport);
		observer.observe(body);
		if (header) observer.observe(header);
		const table = body.querySelector("table");
		if (table) observer.observe(table);
		measure();
		body.addEventListener("scroll", onBodyScroll, {passive: true});
		scrollbar.addEventListener("scroll", onBarScroll, {passive: true});
		return () => {
			body.removeEventListener("scroll", onBodyScroll);
			scrollbar.removeEventListener("scroll", onBarScroll);
			observer.disconnect();
		};
	}, [props.columns?.length, props.dataSource?.length]);

	return <div className={fillHeight ? "database-grid database-grid-fill" : "database-grid"}
		style={fillHeight ? {"--database-grid-body-height": `${metrics.bodyHeight}px`} as CSSProperties : undefined}>
		<div className="database-grid-viewport" ref={viewportRef}>
			<Table<Row> {...props} size="small" pagination={false} scroll={{x: "max-content", y: metrics.bodyHeight}} />
		</div>
		<div className="database-grid-scrollbar" ref={scrollbarRef} hidden={!metrics.overflow}
			style={{width: metrics.viewportWidth}} tabIndex={metrics.overflow ? 0 : -1} aria-label="表格横向滚动">
			<div style={{width: metrics.width}} />
		</div>
	</div>;
}
