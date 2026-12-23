import {accountChangeWarning} from "../utils/draftGuard.ts";
import {useEffect, useState} from "react";
import {Alert, App, AutoComplete, Button, Card, Dropdown, Flex, Form, Input, Modal, Typography} from "antd";
import {CloudServerOutlined, LogoutOutlined, SwapOutlined, UserOutlined} from "@ant-design/icons";
import {useNavigate} from "react-router-dom";
import {savedServers, switchToSavedSession} from "../http/accountSession.ts";
import {isDesktopApp, webOrigin} from "../http/apiBase.ts";
import {defaultServer, hasSavedSession, lastServer, normalizeServer} from "../http/webServer.ts";
import {usesLocalService} from "../http/serviceContext.ts";
import {newPasswordRule, sameAccountName} from "../utils/accountPassword.ts";
import {userStorage} from "../utils/userStorage.ts";
import {login, logout, recoverAccount, type Session} from "../http/accounts.ts";

function LoginForm({currentUser, switchServer = false}: {currentUser?: string; switchServer?: boolean}) {
	const switching = !!currentUser;
	const editableServer = (!switching || switchServer) && !isDesktopApp();
	const initialServer = editableServer && !switchServer
		? defaultServer(window.location.search, webOrigin || lastServer() || import.meta.env.VITE_API_ORIGIN) : "";
	const [servers] = useState(() => editableServer ? savedServers().filter(value => !switchServer || value !== webOrigin) : []);
	const [recovering, setRecovering] = useState(false);
	const [success, setSuccess] = useState("");
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const [form] = Form.useForm();
	const server = normalizeServer(Form.useWatch("server", form) ?? "");
	const canResume = editableServer && !recovering && server && (!switchServer || server !== webOrigin) && hasSavedSession(server);

	function resume() {
		const warning = switching && accountChangeWarning();
		if (warning) return setError(warning);
		try {
			switchToSavedSession(server);
			window.location.replace("/");
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : "请重新登录");
		}
	}

	function switchMode(recover: boolean) {
		const {username, server} = form.getFieldsValue();
		form.resetFields();
		form.setFieldsValue({username, server});
		setRecovering(recover);
		setSuccess("");
		setError("");
	}
	const submit = async ({server, username, password, newPassword, recoveryKey}: {
		server?: string;
		username: string; password: string; newPassword: string; recoveryKey: string;
	}) => {
		if (pending) return;
		const resettingCurrent = recovering && currentUser && (!switchServer || normalizeServer(server ?? "") === webOrigin)
			&& sameAccountName(username, currentUser);
		const warning = switching && (!recovering || resettingCurrent) && accountChangeWarning();
		if (warning) return setError(warning);
		setPending(true);
		setSuccess("");
		setError("");
		try {
			if (recovering) {
				await recoverAccount(username, recoveryKey, newPassword, editableServer ? server : undefined);
				if (resettingCurrent) {
					window.location.replace("/");
					return;
				}
				switchMode(false);
				setSuccess("密码已重置，恢复密钥已失效。请使用新密码登录并重新生成密钥。");
				setPending(false);
				return;
			}
			await login(username.trim(), password, editableServer ? server : undefined);
			window.location.replace("/");
		} catch (reason) {
			setError(reason instanceof Error ? reason.message : "操作失败，请重试");
			setPending(false);
		}
	};
	return (
		<Form form={form} initialValues={{server: initialServer}} layout="vertical" onFinish={submit} disabled={pending} autoComplete="off" preserve={false}>
			{recovering && <Alert style={{marginBottom: 12}} showIcon type="info" title="使用恢复密钥重置密码"
				description="重置后，该账号在所有设备上都会退出登录，恢复密钥随即失效。请先保存工作。" />}
			{success && <Alert style={{marginBottom: 12}} showIcon type="success" title={success} />}
			{editableServer && <Form.Item name="server" label="服务地址" rules={[
				{required: true, message: "请输入服务地址"},
				{validator: (_, value) => !value || normalizeServer(value) ? Promise.resolve()
					: Promise.reject(new Error("请输入有效的 HTTP 或 HTTPS 服务地址，仅含主机和可选端口"))},
			]} extra="请确认服务地址可信，再输入密码或恢复密钥。">
				<AutoComplete autoFocus={!initialServer} allowClear options={servers.map(value => ({value}))}
					onChange={() => {
						form.resetFields(["password", "newPassword", "confirmPassword", "recoveryKey"]);
						setSuccess("");
						setError("");
					}}>
					<Input placeholder="https://tools.example.com" autoCapitalize="none" spellCheck={false} autoComplete="off" />
				</AutoComplete>
			</Form.Item>}
			{canResume && <Form.Item><Button block onClick={resume}>使用已保存的登录</Button></Form.Item>}
			<Form.Item label={editableServer ? "账号" : "用户名"} name="username" rules={[{required: true, whitespace: true, message: "请输入用户名"}]}>
				<Input autoFocus={!editableServer || !!initialServer} autoCapitalize="none" spellCheck={false} />
			</Form.Item>
			{recovering ? <>
				<Form.Item name="recoveryKey" label="恢复密钥" rules={[{required: true, whitespace: true, message: "请输入恢复密钥"}]}>
					<Input.Password placeholder="NTK-…" autoComplete="off" spellCheck={false} />
				</Form.Item>
				<Form.Item name="newPassword" label="新密码" rules={[newPasswordRule]}>
					<Input.Password autoComplete="new-password" />
				</Form.Item>
				<Form.Item name="confirmPassword" label="确认新密码" dependencies={["newPassword"]}
					rules={[({getFieldValue}) => ({
						validator: (_, value) => value && value === getFieldValue("newPassword")
							? Promise.resolve() : Promise.reject(new Error("请重复输入相同的密码")),
					})]}>
					<Input.Password autoComplete="new-password" />
				</Form.Item>
			</> : <Form.Item label="密码" name="password" rules={[{required: true, message: "请输入密码"}]}>
				<Input.Password autoComplete="current-password" />
			</Form.Item>}
			<Flex vertical gap={12}>
				{error && <Alert type="error" showIcon title={error} />}
				{switching && !recovering && <Typography.Text type="secondary">切换后将重新加载所有工具，请先保存当前工作。</Typography.Text>}
				<Button type="primary" htmlType="submit" loading={pending}>{recovering ? "重置密码" : switchServer ? "登录并切换" : switching ? "切换账号" : "登录"}</Button>
				<Button type="link" onClick={() => switchMode(!recovering)}>{recovering ? "返回登录" : "忘记密码"}</Button>
			</Flex>
		</Form>
	);
}

export function LoginPage({connectionFailed = false}: {connectionFailed?: boolean}) {
	return (
		<Flex align="center" justify="center" style={{height: "100dvh", overflow: "auto"}}>
			<Card title="登录 Super Toolbox" style={{width: 360, maxWidth: "95vw", marginBlock: "auto"}}>
				{connectionFailed && <Alert style={{marginBottom: 12}} type="warning" showIcon title="原服务连接失败，请检查或修改服务地址" />}
				<LoginForm />
			</Card>
		</Flex>
	);
}

export function AccountButton({account, collapsed}: {account: Session; collapsed: boolean}) {
	const {modal, message, notification} = App.useApp();
	const navigate = useNavigate();
	const [switching, setSwitching] = useState<"switch" | "server">();
	const [hasPassword, setHasPassword] = useState(account.hasPassword);
	useEffect(() => {
		const update = (event: Event) => setHasPassword((event as CustomEvent<{hasPassword: boolean}>).detail.hasPassword);
		window.addEventListener("accounts-password-changed", update);
		return () => window.removeEventListener("accounts-password-changed", update);
	}, []);

	useEffect(() => {
		if (account.hasRecoveryKey) return;
		const key = "node-tools:recovery-reminder";
		try {
			if (userStorage.getItem(key)) return;
			userStorage.setItem(key, "1");
		} catch {
			// The reminder is optional when browser storage is unavailable.
			return;
		}
		notification.info({
			key, title: "建议备份恢复密钥", placement: "bottomRight", duration: 7,
			description: "请在「用户与权限」中生成并保存恢复密钥，以便忘记密码时找回账号。",
		});
	}, [account, notification]);

	const select = ({key}: {key: string}) => {
		if (key === "profile") return navigate("/accounts");
		if (account.id === "root" && !hasPassword) {
			message.warning("请先在「用户与权限」中为 root 设置密码，再切换账号或退出登录。");
			navigate("/accounts");
			return;
		}
		if (key === "switch" || key === "server") {
			setSwitching(key);
			return;
		}
		modal.confirm({
			title: "退出登录？",
			content: "退出后将关闭所有工具，请先保存当前工作。",
			okText: "退出登录",
			cancelText: "取消",
			async onOk() {
				const warning = accountChangeWarning();
				if (warning) {
					message.warning(warning);
					return;
				}
				try {
					await logout();
					window.location.replace("/");
				} catch (reason) {
					if (!usesLocalService()) window.location.replace("/");
					else message.error(reason instanceof Error ? reason.message : "退出登录失败");
				}
			},
		});
	};

	return (
		<>
			<Dropdown placement="topLeft" trigger={["click"]} menu={{
				items: [
					{key: "profile", label: "用户与权限", icon: <UserOutlined />},
					!isDesktopApp() ? {key: "server", label: "切换服务", icon: <CloudServerOutlined />} : null,
					{key: "switch", label: "切换账号", icon: <SwapOutlined />},
					{key: "logout", label: "退出登录", icon: <LogoutOutlined />},
				],
				onClick: select,
			}}>
				<Button type="text" block icon={<UserOutlined />} title={account.username} aria-label={`当前用户 ${account.username}`}>
					{!collapsed && <Typography.Text ellipsis>{account.username}</Typography.Text>}
				</Button>
			</Dropdown>
			<Modal title={switching === "server" ? "切换服务" : "切换账号"} open={!!switching} onCancel={() => setSwitching(undefined)} footer={null} destroyOnHidden width={380}>
				<LoginForm currentUser={account.username} switchServer={switching === "server"} />
			</Modal>
		</>
	);
}
