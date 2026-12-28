import {Component, useCallback, useRef, type ReactNode} from "react";
import {Button, ConfigProvider, Result} from "antd";
import {KeepAliveActiveContext} from "./keepAliveActive";

// A rejected lazy import stays rejected for the lifetime of the current document.
class ToolErrorBoundary extends Component<{children: ReactNode}, {failed: boolean; resource: boolean}> {
	state = {failed: false, resource: false};

	static getDerivedStateFromError(error: unknown) {
		const resource = /dynamically imported module|module script|importing a module|preload CSS|ChunkLoadError/i.test(String(error));
		return {failed: true, resource};
	}

	render() {
		if (!this.state.failed) return this.props.children;
		return <Result status="warning" title={this.state.resource ? "功能资源加载失败" : "当前功能显示异常"}
			subTitle={this.state.resource
				? "网页可能已更新，或网络连接中断。请先保存其他页面的工作，再刷新网页。"
				: "你可以继续使用其他功能。请先保存工作，再刷新网页重试。"}
			extra={<Button type="primary" onClick={() => window.location.reload()}>刷新网页</Button>} />;
	}
}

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
				<ConfigProvider getPopupContainer={getPopupContainer}>
					<ToolErrorBoundary>{children}</ToolErrorBoundary>
				</ConfigProvider>
			</KeepAliveActiveContext.Provider>
		</div>
	);
}
