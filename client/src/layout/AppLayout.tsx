import {useMemo, useState} from "react";
import {Button, Flex, Layout, Menu} from "antd";
import {MenuFoldOutlined, MenuUnfoldOutlined} from "@ant-design/icons";
import {Navigate, useLocation, useNavigate} from "react-router-dom";
import {KeepAliveOutlet} from "./KeepAliveOutlet";
import {LastRouteRedirect} from "./LastRouteRedirect";
import {
	matchKeepAlivePath,
	readSiderCollapsed,
	writeSiderCollapsed,
} from "./keepAlivePaths";
import {TOOL_MENU_ITEMS, VAULT_MENU_ITEM} from "./toolMenu";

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
	const vaultItems = useMemo(() => toMenuItems([VAULT_MENU_ITEM]), []);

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
					selectedKeys={selected && selected !== "/vault" ? [selected] : []}
					items={toolItems}
					onClick={({key}) => navigate(key)}
				/>
				<Menu
					className="app-sider-vault"
					theme="dark"
					mode="inline"
					selectedKeys={selected === "/vault" ? ["/vault"] : []}
					items={vaultItems}
					onClick={({key}) => navigate(key)}
				/>
			</Sider>
			<Content className="app-shell-content">
				<KeepAliveOutlet />
				{pathname === "/" ? <LastRouteRedirect /> : null}
				{pathname !== "/" && !selected ? <Navigate to="/vault" replace /> : null}
			</Content>
		</Layout>
	);
}
