import {useMemo, useState} from "react";
import {Button, Flex, Layout, Menu} from "antd";
import {MenuFoldOutlined, MenuUnfoldOutlined, TeamOutlined} from "@ant-design/icons";
import {Navigate, useLocation, useNavigate} from "react-router-dom";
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
import {VaultKeyButton} from "./VaultKeyButton";
import {DataShareButtons} from "./DataShareButtons";
import type {Session} from "../http/accounts.ts";
import {AccountButton} from "./AccountAccess";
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
	const allowed = useMemo(() => allowedToolPaths(account?.features), [account]);
	const matched = matchKeepAlivePath(pathname);
	const accountsOpen = account && pathname === "/accounts";
	const selected = accountsOpen ? "/accounts" : matched && allowed.has(matched) ? matched : null;
	const toolItems = useMemo(() => {
		const items = TOOL_MENU_ITEMS.filter(item => allowed.has(item.path));
		return [
			...toMenuItems(items),
			...(account ? [{key: "/accounts", icon: <TeamOutlined />, label: "用户与权限"}] : []),
		];
	}, [account, allowed]);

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
					{!collapsed && <span className="app-sider-title">Node Tools</span>}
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
				<Flex vertical className="app-sider-footer" gap={8}>
					{account && <AccountButton account={account} collapsed={collapsed} />}
					{account && <DownloadHistoryButton collapsed={collapsed} />}
					<VaultKeyButton collapsed={collapsed} />
					{(!account || account.id === "root") && <DataShareButtons collapsed={collapsed} />}
				</Flex>
			</Sider>
			<Content className="app-shell-content">
				<KeepAliveOutlet matched={matched} allowed={allowed} />
				{accountsOpen && <AccountsPage />}
				{pathname === "/" ? <LastRouteRedirect allowed={allowed} /> : null}
				{pathname !== "/" && !selected ? <Navigate to={toolDestination(allowed, DEFAULT_ROUTE)} replace /> : null}
			</Content>
		</Layout>
	);
}
