import {CloseOutlined, LeftOutlined, RightOutlined} from "@ant-design/icons";
import {Button, Dropdown} from "antd";
import {useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent} from "react";
import {
	getRequestTabCloseKeys, nextRequestTabAfterClose, REQUEST_WORKSPACE_ID, requestTabId,
	type RequestTabCloseScope
} from "./requestTabs.ts";

export type RequestTab = {key: string; name: string; method: string; title: string; onDoubleClick?: () => void};

export function RequestTabBar({tabs, activeKey, onSelect, onClose, workspaceId = REQUEST_WORKSPACE_ID, label = "已打开的请求"}: {
	tabs: RequestTab[];
	activeKey: string | null;
	onSelect: (key: string) => void;
	onClose: (key: string, scope: RequestTabCloseScope) => Promise<boolean>;
	workspaceId?: string;
	label?: string;
}) {
	const barRef = useRef<HTMLDivElement>(null);
	const viewportRef = useRef<HTMLDivElement>(null);
	const focusAfterClose = useRef<{closed: Set<string>; next: string | null} | null>(null);
	const [hasOverflow, setHasOverflow] = useState(false);
	const [canScrollLeft, setCanScrollLeft] = useState(false);
	const [canScrollRight, setCanScrollRight] = useState(false);
	const updateScrollButtons = useCallback(() => {
		const bar = barRef.current;
		const viewport = viewportRef.current;
		if (!bar || !viewport) return;
		setHasOverflow(viewport.scrollWidth > bar.clientWidth);
		setCanScrollLeft(viewport.scrollLeft > 0);
		setCanScrollRight(viewport.scrollLeft < viewport.scrollWidth - viewport.clientWidth - 1);
	}, []);

	useLayoutEffect(() => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		const onWheel = (event: WheelEvent) => {
			if (event.ctrlKey || event.shiftKey || !event.cancelable) return;
			const deltaMode = event.deltaMode;
			if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
			const unit = deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
				: deltaMode === WheelEvent.DOM_DELTA_PAGE ? viewport.clientWidth : 1;
			const next = Math.max(0, Math.min(viewport.scrollWidth - viewport.clientWidth, viewport.scrollLeft + event.deltaY * unit));
			if (next === viewport.scrollLeft) return;
			event.preventDefault();
			viewport.scrollLeft = next;
		};
		viewport.addEventListener("wheel", onWheel, {passive: false});
		const observer = new ResizeObserver(updateScrollButtons);
		observer.observe(viewport);
		return () => {
			viewport.removeEventListener("wheel", onWheel);
			observer.disconnect();
		};
	}, [updateScrollButtons]);

	useLayoutEffect(() => {
		const focus = focusAfterClose.current;
		if (focus && !tabs.some((tab) => focus.closed.has(tab.key))) {
			focusAfterClose.current = null;
			const target = focus.next ? document.getElementById(requestTabId(focus.next)) : null;
			(target ?? document.getElementById(workspaceId))?.focus();
		}
		updateScrollButtons();
	}, [tabs, updateScrollButtons, workspaceId]);

	useLayoutEffect(() => {
		if (activeKey) {
			document.getElementById(requestTabId(activeKey))?.parentElement?.scrollIntoView({
				block: "nearest", inline: "nearest"
			});
		}
	}, [activeKey]);

	const close = async (key: string, scope: RequestTabCloseScope = "one") => {
		const keys = tabs.map((tab) => tab.key);
		const closed = new Set(getRequestTabCloseKeys(keys, key, scope));
		const focus = {closed, next: nextRequestTabAfterClose(keys, closed, key)};
		focusAfterClose.current = focus;
		if (!(await onClose(key, scope)) && focusAfterClose.current === focus) {
			focusAfterClose.current = null;
		}
	};

	const scrollTabs = (direction: -1 | 1) => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		viewport.scrollBy({
			left: direction * viewport.clientWidth / 2,
			behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth"
		});
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
		let next: number;
		switch (event.key) {
			case "ArrowLeft": next = (index + tabs.length - 1) % tabs.length; break;
			case "ArrowRight": next = (index + 1) % tabs.length; break;
			case "Home": next = 0; break;
			case "End": next = tabs.length - 1; break;
			case "Delete":
				event.preventDefault();
				void close(tabs[index]!.key);
				return;
			default:
				return;
		}
		event.preventDefault();
		document.getElementById(requestTabId(tabs[next]!.key))?.focus();
	};

	return (
		<div ref={barRef} className="http-client-request-tab-bar">
			{hasOverflow && (
				<Button className="http-client-request-tab-scroll" size="small" icon={<LeftOutlined />} disabled={!canScrollLeft}
					aria-label="向左滚动标签" title="向左滚动标签" onClick={() => scrollTabs(-1)} />
			)}
			<div ref={viewportRef} onScroll={updateScrollButtons} className="http-client-request-tabs"
				role={tabs.length ? "tablist" : undefined} aria-label={label}>
				{tabs.map(({key, name, method, title, onDoubleClick}, index) => (
					<Dropdown key={key} trigger={["contextMenu"]} destroyOnHidden menu={{
						items: [
							{key: "others", label: "关闭其他", disabled: tabs.length === 1},
							{key: "right", label: "关闭右侧标签", disabled: index === tabs.length - 1},
							{key: "left", label: "关闭左侧标签", disabled: index === 0},
							{key: "all", label: "关闭全部"}
						],
						onClick: ({key: scope}) => void close(key, scope as RequestTabCloseScope)
					}}>
						<div role="presentation" className={key === activeKey ? "http-client-request-tab is-active" : "http-client-request-tab"}>
							<button
								type="button"
								id={requestTabId(key)}
								className="http-client-request-tab-select"
								role="tab"
								aria-selected={key === activeKey}
								aria-controls={key === activeKey ? workspaceId : undefined}
								tabIndex={key === (activeKey ?? tabs[0]?.key) ? 0 : -1}
								title={title}
								onClick={() => onSelect(key)}
								onDoubleClick={onDoubleClick}
								onKeyDown={(event) => handleKeyDown(event, index)}
							>
								<span className="http-client-request-tab-method">{method}</span>
								<span className="http-client-request-tab-name">{name}</span>
							</button>
							<Button
								type="text"
								size="small"
								icon={<CloseOutlined />}
								title="关闭标签"
								aria-label={`关闭 ${name}`}
								tabIndex={-1}
								onClick={() => void close(key)}
							/>
						</div>
					</Dropdown>
				))}
			</div>
			{hasOverflow && (
				<Button className="http-client-request-tab-scroll" size="small" icon={<RightOutlined />} disabled={!canScrollRight}
					aria-label="向右滚动标签" title="向右滚动标签" onClick={() => scrollTabs(1)} />
			)}
		</div>
	);
}
