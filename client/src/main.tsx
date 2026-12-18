import {StrictMode, type ReactNode} from "react";
import {createRoot} from "react-dom/client";
import {App, Button, ConfigProvider, Result, Spin, theme} from "antd";
import "antd/dist/reset.css";
import "./index.css";
import "./App.css";
import {isDesktopApp} from "./http/apiBase.ts";
import {session} from "./http/accounts.ts";
import {LoginPage} from "./layout/AccountAccess.tsx";
import {initializeUserStorage} from "./utils/userStorage.ts";
import {preventBrowserPageShortcuts} from "./utils/preventBrowserPageShortcuts";

preventBrowserPageShortcuts();

const root = createRoot(document.getElementById("root")!);
function render(content: ReactNode) {
	root.render(
		<StrictMode>
			<ConfigProvider theme={{algorithm: theme.darkAlgorithm, token: {colorPrimary: "#1677ff", borderRadius: 6}}}>
				<App>{content}</App>
			</ConfigProvider>
		</StrictMode>,
	);
}

async function start() {
	render(<Spin fullscreen />);
	try {
		const account = isDesktopApp() ? await session() : undefined;
		if (account === null) return render(<LoginPage />);
		if (account) initializeUserStorage(account.id);
		// Load tools only after the request token and storage namespace are ready.
		const {AppRoutes} = await import("./AppRoutes.tsx");
		render(<AppRoutes account={account} />);
	} catch (error) {
		render(<Result status="error" title="无法启动 Node Tools"
			subTitle={error instanceof Error ? error.message : "请重试"}
			extra={<Button onClick={() => window.location.reload()}>重新加载</Button>} />);
	}
}

if (isDesktopApp()) {
	window.addEventListener("pageshow", event => {
		if (event.persisted) window.location.reload();
	});
}
void start();
