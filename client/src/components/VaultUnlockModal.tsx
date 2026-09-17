import {useEffect, useRef, useState} from "react";
import {Button, Form, Input, InputNumber, Modal, Popconfirm, Select, Space, Typography, message} from "antd";
import type {InputRef} from "antd";
import vault, {type VaultIdleUnit, type VaultStatus} from "../http/vault.ts";
import {notifyVaultStatusChanged} from "../utils/vaultStatusSync.ts";

const {Text} = Typography;

const idleUnitOptions = [
	{value: "minutes" as const, label: "分钟"},
	{value: "hours" as const, label: "小时"},
];

const defaultIdleTimeout = 8;
const defaultIdleUnit: VaultIdleUnit = "hours";

export type VaultUnlockModalProps = {
	open: boolean;
	onCancel: () => void;
	onUnlocked: () => void;
};

export default function VaultUnlockModal({open, onCancel, onUnlocked}: VaultUnlockModalProps) {
	const [status, setStatus] = useState<VaultStatus | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const submittingRef = useRef(false);
	const keyInputRef = useRef<InputRef>(null);
	const [form] = Form.useForm<{
		key: string;
		idleTimeout: number;
		idleUnit: VaultIdleUnit;
	}>();

	const refreshStatus = async () => {
		try {
			const res = await vault.getStatus();
			if (res.code === 200 && res.result) {
				setStatus(res.result);
			}
		} catch {
			// ignore
		}
	};

	useEffect(() => {
		if (!open) return;
		form.setFieldsValue({idleTimeout: defaultIdleTimeout, idleUnit: defaultIdleUnit});
		void refreshStatus();
	}, [open, form]);

	const handleUnlock = async () => {
		if (submittingRef.current) return;
		try {
			const values = await form.validateFields();
			submittingRef.current = true;
			setSubmitting(true);
			try {
				const res = await vault.unlock(values);
				if (res.code === 200) {
					message.success("已解锁");
					form.resetFields();
					notifyVaultStatusChanged();
					onUnlocked();
				} else {
					message.error(res.message || "密钥不正确");
					await refreshStatus();
				}
			} finally {
				submittingRef.current = false;
				setSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handleWipeReset = async () => {
		if (submittingRef.current) return;
		submittingRef.current = true;
		setSubmitting(true);
		try {
			const res = await vault.wipeReset();
			if (res.code === 200) {
				message.success("已重置为设备默认加密");
				form.resetFields();
				notifyVaultStatusChanged();
				onUnlocked();
			} else {
				message.error(res.message || "重置失败");
				await refreshStatus();
			}
		} finally {
			submittingRef.current = false;
			setSubmitting(false);
		}
	};

	const showWipe = (status?.failCount ?? 0) >= 3;

	return (
		<Modal
			title="输入密钥"
			open={open}
			onCancel={onCancel}
			footer={[
				...(showWipe
					? [
							<Popconfirm
								key="wipe"
								title="确认重置密钥？"
								description="重置后将删除全部已保存的加密账号密码等凭据，并恢复为设备默认加密。此操作不可恢复。若仍记得密钥，可取消后继续尝试输入。"
								okText="确认重置"
								cancelText="取消"
								okButtonProps={{danger: true}}
								onConfirm={() => void handleWipeReset()}
							>
								<Button danger loading={submitting}>
									重置密钥
								</Button>
							</Popconfirm>,
						]
					: []),
				<Button key="cancel" onClick={onCancel}>
					取消
				</Button>,
				<Button key="ok" type="primary" loading={submitting} onClick={() => void handleUnlock()}>
					解锁
				</Button>,
			]}
			destroyOnHidden
			afterOpenChange={visible => {
				if (!visible) return;
				requestAnimationFrame(() => {
					keyInputRef.current?.focus();
				});
			}}
		>
			<Form
				form={form}
				layout="vertical"
				initialValues={{idleTimeout: defaultIdleTimeout, idleUnit: defaultIdleUnit}}
				onFinish={() => void handleUnlock()}
			>
				{status?.keyHint ? (
					<Text type="secondary" style={{display: "block", marginBottom: 12}}>
						提示：{status.keyHint}
					</Text>
				) : null}
				<Form.Item name="key" label="密钥" rules={[{required: true, message: "请输入密钥"}]}>
					<Input.Password ref={keyInputRef} autoFocus onPressEnter={() => void handleUnlock()} />
				</Form.Item>
				<Form.Item label="不活跃超时">
					<Space.Compact style={{width: "100%"}}>
						<Form.Item
							name="idleTimeout"
							noStyle
							rules={[{required: true, type: "number", min: 1, message: "至少为 1"}]}
						>
							<InputNumber min={1} style={{width: "60%"}} onPressEnter={() => void handleUnlock()} />
						</Form.Item>
						<Form.Item name="idleUnit" noStyle rules={[{required: true}]}>
							<Select options={idleUnitOptions} style={{width: "40%"}} />
						</Form.Item>
					</Space.Compact>
				</Form.Item>
			</Form>
		</Modal>
	);
}
