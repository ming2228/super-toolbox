import {useEffect, useMemo, useState} from "react";
import {Button, Flex, Layout, Menu, Tooltip} from "antd";
import {MenuFoldOutlined, MenuUnfoldOutlined, SettingOutlined} from "@ant-design/icons";
import {Navigate, useLocation, useNavigate} from "react-router-dom";
import {CanReceiveSharesContext} from "./keepAliveActive";
import {KeepAliveOutlet} from "./KeepAliveOutlet";
import {LastRouteRedirect} from "./LastRouteRedirect";
import {
	DEFAULT_ROUTE,
	allowedToolPaths,
	toolDestination,
	matchKeepAlivePath,
	readSiderCollapsed,
	writeSiderCollapsed,
} from "./keepAlivePaths";
import {TOOL_MENU_ITEMS} from "./toolMenu";
import {DataShareButtons} from "./DataShareButtons";
import {isLocalRunnerService} from "../http/serviceContext.ts";
import {isDesktopApp} from "../http/apiBase.ts";
import {currentFeatures, type Session} from "../http/accounts.ts";
import {AccountButton} from "./AccountAccess";
import ServerSettingsPage from "../pages/ServerSettingsPage";
import AccountsPage from "../pages/AccountsPage";
import {DownloadHistoryButton} from "./DownloadHistoryButton";

const {Sider, Content} = Layout;

function toMenuItems(items: typeof TOOL_MENU_ITEMS) {
	return items.map((item) => ({
		key: item.path,
		icon: <item.icon />,
		label: item.title,
	}));
}

export default function AppLayout({account}: {account?: Session}) {
	const {pathname} = useLocation();
	const navigate = useNavigate();
	const [collapsed, setCollapsed] = useState(() => readSiderCollapsed());
	const [features, setFeatures] = useState(account?.features);
	useEffect(() => {
		if (!account || account.id === "root") return;
		let cancelled = false;
		let loading = false;
		const refresh = async () => {
			if (loading || document.hidden) return;
			loading = true;
			try {
				const next = await currentFeatures(account.id);
				if (cancelled) return;
				if (!next) return window.location.reload();
				if (next.length !== features?.length || next.some(feature => !features.includes(feature))) {
					setFeatures(next);
					window.dispatchEvent(new Event("node-tools-mcp-changed"));
				}
			} catch {
				// Keep the current menu during network interruptions and retry on the next check.
			} finally {
				loading = false;
			}
		};
		const timer = window.setInterval(refresh, 15000);
		window.addEventListener("focus", refresh);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
			window.removeEventListener("focus", refresh);
		};
	}, [account, features]);
	const allowed = useMemo(() => {
		const paths = allowedToolPaths(features, account?.id);
		const local = isLocalRunnerService();
		if (!account || (account.id === "root" && !local)) paths.delete("/project-runner");
		return paths;
	}, [features, account?.id]);
	const matched = matchKeepAlivePath(pathname);
	const accountsOpen = account && pathname === "/accounts";
	const serverSettings = account?.id === "root" && features?.includes("server-settings");
	const serverOpen = serverSettings && pathname === "/server-settings";
	const selected = accountsOpen || serverOpen ? pathname : matched && allowed.has(matched) ? matched : null;
	const toolItems = useMemo(() => toMenuItems(TOOL_MENU_ITEMS.filter(item => allowed.has(item.path))), [allowed]);

	const onCollapse = (next: boolean) => {
		setCollapsed(next);
		writeSiderCollapsed(next);
	};

	return (
		<Layout className="app-shell">
			<Sider
				className="app-sider"
				theme="dark"
				collapsible
				collapsed={collapsed}
				onCollapse={onCollapse}
				trigger={null}
				width={208}
				collapsedWidth={64}
			>
				<Flex className="app-sider-brand" align="center" justify="space-between">
					{!collapsed && <span className="app-sider-title">Super Toolbox</span>}
					<Button
						type="text"
						aria-label={collapsed ? "展开侧栏" : "折叠侧栏"}
						icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
						onClick={() => onCollapse(!collapsed)}
					/>
				</Flex>
				<Menu
					className="app-sider-menu"
					theme="dark"
					mode="inline"
					selectedKeys={selected ? [selected] : []}
					items={toolItems}
					onClick={({key}) => navigate(key)}
				/>
				<Flex vertical={collapsed} align="center" justify="space-evenly" className="app-sider-footer">
					{serverSettings && <Tooltip title="服务端设置" placement={collapsed ? "right" : "top"}>
						<Button type={serverOpen ? "primary" : "text"} icon={<SettingOutlined />} aria-label="服务端设置"
							aria-current={serverOpen ? "page" : undefined} onClick={() => navigate("/server-settings")} />
					</Tooltip>}
					{account && <AccountButton account={account} collapsed={collapsed} active={!!accountsOpen} />}
					{account && (isDesktopApp() || isLocalRunnerService()) && <DownloadHistoryButton collapsed={collapsed} />}
					{(!account || account.id === "root") && <DataShareButtons collapsed={collapsed} />}
				</Flex>
			</Sider>
			<Content className="app-shell-content">
				<CanReceiveSharesContext.Provider value={!!account && account.id !== "root"}>
					<KeepAliveOutlet matched={matched} allowed={allowed} />
				</CanReceiveSharesContext.Provider>
				{accountsOpen && <AccountsPage />}
				{serverOpen && <ServerSettingsPage canManageRunner={allowed.has("/project-runner")} />}
				{pathname === "/" ? <LastRouteRedirect allowed={allowed} /> : null}
				{pathname !== "/" && !selected ? <Navigate to={toolDestination(allowed, DEFAULT_ROUTE)} replace /> : null}
			</Content>
		</Layout>
	);
}
