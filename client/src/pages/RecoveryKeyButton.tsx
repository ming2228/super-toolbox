import {useState} from "react";
import {Alert, App, Button, Flex, Form, Input, Modal, Typography} from "antd";
import {KeyOutlined} from "@ant-design/icons";
import {generateRecoveryKey, recoveryStatus, revokeRecoveryKey} from "../http/accounts.ts";
import {copyToClipboard} from "../utils/utils.ts";
import {saveDownload} from "../utils/saveDownload.ts";

export default function RecoveryKeyButton() {
	const {message} = App.useApp();
	const [status, setStatus] = useState<Awaited<ReturnType<typeof recoveryStatus>>>();
	const [busy, setBusy] = useState(false);
	const [secret, setSecret] = useState("");
	const [form] = Form.useForm<{currentPassword?: string}>();

	async function open() {
		setBusy(true);
		try {
			setStatus(await recoveryStatus());
		} catch (error) {
			message.error(error instanceof Error ? error.message : "无法获取恢复密钥状态");
		} finally {
			setBusy(false);
		}
	}

	function close() {
		if (busy) return;
		setSecret("");
		setStatus(undefined);
	}

	async function change(revoke: boolean) {
		if (busy) return;
		setBusy(true);
		try {
			const {currentPassword = ""} = await form.validateFields();
			if (revoke) {
				await revokeRecoveryKey(currentPassword);
				setStatus(undefined);
				message.success("已撤销恢复密钥");
			} else {
				setSecret((await generateRecoveryKey(currentPassword)).recoveryKey);
			}
		} catch (error) {
			if (error instanceof Error) message.error(error.message);
		} finally {
			setBusy(false);
		}
	}

	async function download() {
		try {
			const result = await saveDownload(new Blob([secret], {type: "text/plain"}), "super-toolbox-recovery.txt");
			if (result === "browser") message.success("已发起下载");
		} catch {
			message.error("下载失败，请复制密钥并妥善保存");
		}
	}

	return <>
		<Button icon={<KeyOutlined />} loading={busy && !status} onClick={open}>我的恢复密钥</Button>
		{status && <Modal title="我的恢复密钥" open footer={null} onCancel={close}
			closable={!secret && !busy} keyboard={!secret && !busy} mask={{closable: false}}>
			{secret ? <Flex vertical gap={16}>
				<Alert showIcon type="warning" title="恢复密钥仅显示这一次"
					description="任何持有密钥的人都能重置你的密码。请将密钥单独保存在安全位置，切勿发给他人。TXT 文件为明文。" />
				<Typography.Text code style={{wordBreak: "break-all"}}>{secret}</Typography.Text>
				<Flex gap={8} wrap>
					<Button onClick={() => copyToClipboard(secret).then(
						() => message.success("已复制恢复密钥"), () => message.error("复制失败，请手动复制"))}>复制</Button>
					<Button onClick={download}>下载 TXT</Button>
					<Button type="primary" onClick={close}>我已保存</Button>
				</Flex>
			</Flex> : <Form form={form} layout="vertical" disabled={busy} clearOnDestroy>
				<Alert showIcon type="warning" style={{marginBottom: 16}}
					title={status.hasRecoveryKey ? "已设置恢复密钥。重新生成或撤销后，旧密钥立即失效。" : "尚未设置恢复密钥"}
					description={status.root
						? "如果 root 密码和恢复密钥都丢失，将无法找回原有数据，只能移走整个数据目录后重新初始化。"
						: "忘记密码时，可使用恢复密钥重置密码。如果密码和密钥都丢失，请联系上级重置密码。"} />
				{status.needsPassword && <Form.Item label="当前密码" name="currentPassword"
					rules={[{required: true, message: "请输入当前密码"}]}>
					<Input.Password autoComplete="current-password" />
				</Form.Item>}
				<Flex gap={8} justify="end" wrap>
					{status.hasRecoveryKey && <Button danger onClick={() => change(true)}>撤销恢复密钥</Button>}
					<Button type="primary" onClick={() => change(false)}>{status.hasRecoveryKey ? "重新生成恢复密钥" : "生成恢复密钥"}</Button>
				</Flex>
			</Form>}
		</Modal>}
	</>;
}
