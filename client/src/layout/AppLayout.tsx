import {useMemo, useState} from "react";
import {Button, Flex, Layout, Menu} from "antd";
import {MenuFoldOutlined, MenuUnfoldOutlined} from "@ant-design/icons";
import {Navigate, useLocation, useNavigate} from "react-router-dom";
import {KeepAliveOutlet} from "./KeepAliveOutlet";
import {LastRouteRedirect} from "./LastRouteRedirect";
import {
	DEFAULT_ROUTE,
	matchKeepAlivePath,
	readSiderCollapsed,
	writeSiderCollapsed,
} from "./keepAlivePaths";
import {TOOL_MENU_ITEMS} from "./toolMenu";
import {VaultKeyButton} from "./VaultKeyButton";
import {DataShareButtons} from "./DataShareButtons";

import {isDesktopApp} from "../http/apiBase.ts";
import {DownloadHistoryButton} from "./DownloadHistoryButton";

const {Sider, Content} = Layout;

function toMenuItems(items: typeof TOOL_MENU_ITEMS) {
	return items.map((item) => ({
		key: item.path,
		icon: <item.icon />,
		label: item.title,
	}));
}

export default function AppLayout() {
	const {pathname} = useLocation();
	const navigate = useNavigate();
	const [collapsed, setCollapsed] = useState(() => readSiderCollapsed());
	const selected = matchKeepAlivePath(pathname);

	const toolItems = useMemo(() => toMenuItems(TOOL_MENU_ITEMS), []);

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
					{isDesktopApp() && <DownloadHistoryButton collapsed={collapsed} />}
					<VaultKeyButton collapsed={collapsed} />
					<DataShareButtons collapsed={collapsed} />
				</Flex>
			</Sider>
			<Content className="app-shell-content">
				<KeepAliveOutlet />
				{pathname === "/" ? <LastRouteRedirect /> : null}
				{pathname !== "/" && !selected ? <Navigate to={DEFAULT_ROUTE} replace /> : null}
			</Content>
		</Layout>
	);
}
