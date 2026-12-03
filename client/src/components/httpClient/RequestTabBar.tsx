import {CloseOutlined} from "@ant-design/icons";
import {Button} from "antd";
import {useLayoutEffect, useRef, type KeyboardEvent} from "react";
import {REQUEST_WORKSPACE_ID, requestTabId} from "./requestTabs.ts";

export type RequestTab = {key: string; name: string; method: string; title: string};

export function RequestTabBar({tabs, activeKey, onSelect, onClose}: {
	tabs: RequestTab[];
	activeKey: string | null;
	onSelect: (key: string) => void;
	onClose: (key: string) => void;
}) {
	const focusAfterClose = useRef<{closed: string; next: string | undefined} | null>(null);

	useLayoutEffect(() => {
		const focus = focusAfterClose.current;
		if (focus && !tabs.some((tab) => tab.key === focus.closed)) {
			focusAfterClose.current = null;
			const target = focus.next ? document.getElementById(requestTabId(focus.next)) : null;
			(target ?? document.getElementById(REQUEST_WORKSPACE_ID))?.focus();
		}
	}, [tabs]);

	useLayoutEffect(() => {
		if (activeKey) {
			document.getElementById(requestTabId(activeKey))?.parentElement?.scrollIntoView({
				block: "nearest", inline: "nearest"
			});
		}
	}, [activeKey]);

	const close = (index: number) => {
		const closed = tabs[index]!.key;
		focusAfterClose.current = {closed, next: (tabs[index + 1] ?? tabs[index - 1])?.key};
		onClose(closed);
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
				close(index);
				return;
			default:
				return;
		}
		event.preventDefault();
		document.getElementById(requestTabId(tabs[next]!.key))?.focus();
	};

	return (
		<div className="http-client-request-tabs" role={tabs.length ? "tablist" : undefined} aria-label="已打开的请求">
			{tabs.map(({key, name, method, title}, index) => (
				<div key={key} role="presentation" className={key === activeKey ? "http-client-request-tab is-active" : "http-client-request-tab"}>
					<button
						type="button"
						id={requestTabId(key)}
						className="http-client-request-tab-select"
						role="tab"
						aria-selected={key === activeKey}
						aria-controls={key === activeKey ? REQUEST_WORKSPACE_ID : undefined}
						tabIndex={key === (activeKey ?? tabs[0]?.key) ? 0 : -1}
						title={title}
						onClick={() => onSelect(key)}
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
						onClick={() => close(index)}
					/>
				</div>
			))}
		</div>
	);
}
