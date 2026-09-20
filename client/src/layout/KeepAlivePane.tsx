import {useCallback, useRef, type ReactNode} from "react";
import {ConfigProvider} from "antd";
import {KeepAliveActiveContext} from "./keepAliveActive";

export function KeepAlivePane({
	active,
	children,
}: {
	active: boolean;
	children: ReactNode;
}) {
	const rootRef = useRef<HTMLDivElement>(null);
	const getPopupContainer = useCallback(() => rootRef.current ?? document.body, []);

	return (
		<div
			ref={rootRef}
			className="keep-alive-pane"
			hidden={!active}
			style={{
				display: active ? "flex" : "none",
				flexDirection: "column",
				flex: 1,
				minHeight: 0,
				minWidth: 0,
				height: "100%",
				overflow: "auto",
				position: "relative",
			}}
		>
			<KeepAliveActiveContext.Provider value={active}>
				<ConfigProvider getPopupContainer={getPopupContainer}>{children}</ConfigProvider>
			</KeepAliveActiveContext.Provider>
		</div>
	);
}
