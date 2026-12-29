import "./utils/upgradeStorage.ts";
import {StrictMode, type ReactNode} from "react";
import {createRoot} from "react-dom/client";
import {App, Button, ConfigProvider, Result, Spin, theme} from "antd";
import "antd/dist/reset.css";
import "./index.css";
import "./App.css";
import {isDesktopApp, webOrigin} from "./http/apiBase.ts";
import {logout, session} from "./http/accounts.ts";
import {LoginPage} from "./layout/AccountAccess.tsx";
import {ServiceConnections} from "./layout/ServiceConnections.tsx";
import {activeServiceId} from "./http/serviceContext.ts";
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
	render(window.superToolboxDesktop === true ? (
		<div className="service-login">
			<ServiceConnections login />
			<div className="service-spinner"><Spin size="large" /></div>
		</div>
	) : <Spin fullscreen />);
	let canLogout = false;
	try {
		const lanPage = !isDesktopApp() && /^\/(?:lan-upload\/?$|lan-receive\/?$|share\/[^/]+)/.test(window.location.pathname);
		const account = lanPage ? undefined : !isDesktopApp() && !webOrigin ? null : await session();
		if (account === null) return render(window.superToolboxDesktop === true ? (
			<div className="service-login">
				<ServiceConnections login />
				<LoginPage />
			</div>
		) : <LoginPage />);
		if (account) {
			if (webOrigin) {
				const page = new URL(window.location.href);
				if (page.searchParams.has("server")) {
					page.searchParams.delete("server");
					window.history.replaceState(window.history.state, "", page);
				}
			}
			canLogout = account.hasPassword;
			initializeUserStorage(account.id, isDesktopApp(), activeServiceId());
		}
		// Load tools only after the request token and storage namespace are ready.
		const {AppRoutes} = await import("./AppRoutes.tsx");
		render(<AppRoutes account={account} />);
	} catch (error) {
		if (!isDesktopApp() && !canLogout) return render(<LoginPage connectionFailed />);
		render(<Result status="error" title="无法启动 Super Toolbox"
			subTitle={error instanceof Error ? error.message : "请重试"}
			extra={<>
				<Button onClick={() => window.location.reload()}>重新加载</Button>
				<ServiceConnections />
				{canLogout && <Button onClick={async () => {
					try { await logout(); } catch { /* Recheck the current session after reload. */ }
					window.location.reload();
				}}>退出登录</Button>}
			</>} />);
	}
}

window.addEventListener("pageshow", event => {
	if (event.persisted) window.location.reload();
});
if (window.toolboxCapture?.ticket) {
	void import("./components/capture/CaptureRoot").then(({default: CaptureRoot}) => render(<CaptureRoot/>))
		.catch(() => render(<Result status="error" title="截图组件加载失败" extra={<Button onClick={()=>window.close()}>关闭</Button>}/>));
} else void start();
