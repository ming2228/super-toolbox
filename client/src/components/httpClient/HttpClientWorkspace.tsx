import {userStorage} from "../../utils/userStorage.ts";
import {useRef, useState, type ReactNode} from "react";
import {REQUEST_WORKSPACE_ID, requestTabId} from "./requestTabs.ts";

const STORAGE_KEY = "http-client-request-height-percent";
const DEFAULT_REQUEST_HEIGHT = 44;
const MIN_REQUEST_HEIGHT = 25;
const MAX_REQUEST_HEIGHT = 75;

function clampRequestHeight(percent: number) {
	return Math.max(MIN_REQUEST_HEIGHT, Math.min(MAX_REQUEST_HEIGHT, percent));
}

function readRequestHeight() {
	try {
		const value = Number(userStorage.getItem(STORAGE_KEY));
		if (value >= MIN_REQUEST_HEIGHT && value <= MAX_REQUEST_HEIGHT) return value;
	} catch {
		// The split remains usable in sessions with browser storage disabled.
	}
	return DEFAULT_REQUEST_HEIGHT;
}

function saveRequestHeight(percent: number) {
	try {
		userStorage.setItem(STORAGE_KEY, String(percent));
	} catch {
		// The current page keeps the adjusted height in state.
	}
}

export function HttpClientWorkspace({children, response, activeTabKey}: {
	children: ReactNode;
	response?: ReactNode;
	activeTabKey: string | null;
}) {
	const workspaceRef = useRef<HTMLDivElement>(null);
	const [requestHeight, setRequestHeight] = useState(readRequestHeight);
	const drag = useRef({offset: 0, height: requestHeight});
	const hasResponsePane = response != null;
	return (
		<div
			ref={workspaceRef}
			id={REQUEST_WORKSPACE_ID}
			role={activeTabKey ? "tabpanel" : undefined}
			aria-labelledby={activeTabKey ? requestTabId(activeTabKey) : undefined}
			tabIndex={-1}
			className="http-client-workspace"
			style={hasResponsePane ? {
				gridTemplateRows: `minmax(0, ${requestHeight}fr) auto minmax(0, ${100 - requestHeight}fr)`
			} : undefined}
		>
			{children}
			{hasResponsePane && (
				<>
					<div
						className="http-client-splitter"
						role="separator"
						aria-label="调整请求区和响应区高度"
						aria-orientation="horizontal"
						aria-valuemin={MIN_REQUEST_HEIGHT}
						aria-valuemax={MAX_REQUEST_HEIGHT}
						aria-valuenow={Math.round(requestHeight)}
						tabIndex={0}
						onPointerDown={(event) => {
							if (event.button !== 0 || !event.isPrimary) return;
							const handle = event.currentTarget;
							drag.current = {offset: event.clientY - handle.getBoundingClientRect().top, height: requestHeight};
							handle.setPointerCapture(event.pointerId);
						}}
						onPointerMove={(event) => {
							const handle = event.currentTarget;
							if (!handle.hasPointerCapture(event.pointerId) || !workspaceRef.current) return;
							const bounds = workspaceRef.current.getBoundingClientRect();
							const available = bounds.height - handle.offsetHeight;
							if (available <= 0) return;
							const percent = ((event.clientY - bounds.top - drag.current.offset) / available) * 100;
							drag.current.height = clampRequestHeight(percent);
							setRequestHeight(drag.current.height);
						}}
						onLostPointerCapture={() => saveRequestHeight(drag.current.height)}
						onKeyDown={(event) => {
							if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
							event.preventDefault();
							const next = clampRequestHeight(requestHeight + (event.key === "ArrowUp" ? -5 : 5));
							setRequestHeight(next);
							saveRequestHeight(next);
						}}
					/>
					<div className="http-client-response">{response}</div>
				</>
			)}
		</div>
	);
}
