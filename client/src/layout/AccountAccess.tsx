import {useEffect, useState} from "react";
import {Alert, App, Button, Card, Dropdown, Flex, Form, Input, Modal, Typography} from "antd";
import {LogoutOutlined, SwapOutlined, UserOutlined} from "@ant-design/icons";
import {useNavigate} from "react-router-dom";
import {login, logout, type Session} from "../http/accounts.ts";

function LoginForm({switching = false}: {switching?: boolean}) {
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const submit = async ({username, password}: {username: string; password: string}) => {
		if (pending) return;
		setPending(true);
		setError("");
		try {
			await login(username.trim(), password);
			window.location.replace("/");
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : "登录失败，请重试");
			setPending(false);
		}
	};
	return (
		<Form layout="vertical" onFinish={submit} disabled={pending} autoComplete="off">
			<Form.Item label="用户名" name="username" rules={[{required: true, whitespace: true, message: "请输入用户名"}]}>
				<Input autoFocus autoCapitalize="none" spellCheck={false} />
			</Form.Item>
			<Form.Item label="密码" name="password" rules={[{required: true, message: "请输入密码"}]}>
				<Input.Password autoComplete="off" />
			</Form.Item>
			<Flex vertical gap={12}>
				{error && <Alert type="error" showIcon title={error} />}
				{switching && <Typography.Text type="secondary">切换后将重新加载所有工具，请先保存当前工作。</Typography.Text>}
				<Button type="primary" htmlType="submit" loading={pending}>{switching ? "切换账号" : "登录"}</Button>
			</Flex>
		</Form>
	);
}

export function LoginPage() {
	return (
		<Flex align="center" justify="center" style={{minHeight: "100vh"}}>
			<Card title="登录 Node Tools" style={{width: 360, maxWidth: "95vw"}}><LoginForm /></Card>
		</Flex>
	);
}

export function AccountButton({account, collapsed}: {account: Session; collapsed: boolean}) {
	const {modal, message} = App.useApp();
	const navigate = useNavigate();
	const [switching, setSwitching] = useState(false);
	const [hasPassword, setHasPassword] = useState(account.hasPassword);
	useEffect(() => {
		const update = (event: Event) => setHasPassword((event as CustomEvent<{hasPassword: boolean}>).detail.hasPassword);
		window.addEventListener("accounts-password-changed", update);
		return () => window.removeEventListener("accounts-password-changed", update);
	}, []);

	const select = ({key}: {key: string}) => {
		if (key === "profile") return navigate("/accounts");
		if (account.id === "root" && !hasPassword) {
			message.warning("请先在「用户与权限」中为 root 设置密码，再切换账号或退出登录。");
			navigate("/accounts");
			return;
		}
		if (key === "switch") {
			setSwitching(true);
			return;
		}
		modal.confirm({
			title: "退出登录？",
			content: "退出后将关闭所有工具，请先保存当前工作。",
			okText: "退出登录",
			cancelText: "取消",
			async onOk() {
				try {
					await logout();
					window.location.replace("/");
				} catch (reason) {
					message.error(reason instanceof Error ? reason.message : "退出登录失败");
				}
			},
		});
	};

	return (
		<>
			<Dropdown placement="topLeft" trigger={["click"]} menu={{
				items: [
					{key: "profile", label: "用户与权限", icon: <UserOutlined />},
					{key: "switch", label: "切换账号", icon: <SwapOutlined />},
					{key: "logout", label: "退出登录", icon: <LogoutOutlined />},
				],
				onClick: select,
			}}>
				<Button type="text" block icon={<UserOutlined />} title={account.username} aria-label={`当前用户 ${account.username}`}>
					{!collapsed && <Typography.Text ellipsis>{account.username}</Typography.Text>}
				</Button>
			</Dropdown>
			<Modal title="切换账号" open={switching} onCancel={() => setSwitching(false)} footer={null} destroyOnHidden width={380}>
				<LoginForm switching />
			</Modal>
		</>
	);
}
