import {useEffect, useState} from "react";
import {
	Button,
	Flex,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Select,
	Space,
	Tooltip,
	Typography,
	message,
} from "antd";
import {LockOutlined} from "@ant-design/icons";
import VaultUnlockModal from "../components/VaultUnlockModal.tsx";
import vault, {type VaultIdleUnit, type VaultStatus} from "../http/vault.ts";
import {notifyVaultStatusChanged, subscribeVaultStatusChanged} from "../utils/vaultStatusSync.ts";

const {Text} = Typography;

const idleUnitOptions = [
	{value: "minutes" as const, label: "分钟"},
	{value: "hours" as const, label: "小时"},
];

type KeyModal = "set" | "unlock" | "manage" | null;
type ManageStep = "oldKey" | "choose" | "modify";

export function VaultKeyButton({collapsed}: {collapsed: boolean}) {
	const [unavailable, setUnavailable] = useState(false);
	const [status, setStatus] = useState<VaultStatus | null>(null);
	const [keyModal, setKeyModal] = useState<KeyModal>(null);
	const [submitting, setSubmitting] = useState(false);
	const [manageStep, setManageStep] = useState<ManageStep>("oldKey");
	const [manageOldKey, setManageOldKey] = useState("");

	const [setForm] = Form.useForm<{
		key: string;
		confirmKey: string;
		idleTimeout: number;
		idleUnit: VaultIdleUnit;
		hint?: string;
	}>();
	const [manageOldForm] = Form.useForm<{oldKey: string}>();
	const [modifyForm] = Form.useForm<{newKey: string; confirmNewKey: string; hint?: string}>();

	const refreshStatus = async () => {
		try {
			const res = await vault.getStatus();
			setUnavailable(res.code === 501);
			if (res.code === 501) {
				setStatus(null);
			} else if (res.code === 200 && res.result) {
				setStatus(res.result);
			} else {
				message.error(res.message || "无法获取密钥状态");
			}
		} catch {
			message.error("无法获取密钥状态");
		}
	};

	useEffect(() => {
		void refreshStatus();
		return subscribeVaultStatusChanged(() => {
			void refreshStatus();
		});
	}, []);

	const buttonLabel = unavailable ? "密钥库暂不可用" :
		status?.userKeyEnabled && !status.unlocked ? "输入密钥" : "设置密钥";

	const openKeyModal = () => {
		if (!status) return;
		if (!status.userKeyEnabled) {
			setForm.setFieldsValue({idleTimeout: 30, idleUnit: "minutes"});
			setKeyModal("set");
			return;
		}
		if (!status.unlocked) {
			setKeyModal("unlock");
			return;
		}
		setManageStep("oldKey");
		setManageOldKey("");
		manageOldForm.resetFields();
		modifyForm.resetFields();
		setKeyModal("manage");
	};

	const closeKeyModal = () => {
		setKeyModal(null);
		setManageStep("oldKey");
		setManageOldKey("");
		setForm.resetFields();
		manageOldForm.resetFields();
		modifyForm.resetFields();
	};

	const handleSetKey = async () => {
		try {
			const values = await setForm.validateFields();
			setSubmitting(true);
			try {
				const res = await vault.setKey(values);
				if (res.code === 200) {
					message.success("密钥已设置");
					closeKeyModal();
					notifyVaultStatusChanged();
					await refreshStatus();
				} else {
					message.error(res.message || "设置失败");
				}
			} finally {
				setSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handleWipeReset = async () => {
		setSubmitting(true);
		try {
			const res = await vault.wipeReset();
			if (res.code === 200) {
				message.success("已重置为设备默认加密");
				closeKeyModal();
				notifyVaultStatusChanged();
				await refreshStatus();
			} else {
				message.error(res.message || "重置失败");
				await refreshStatus();
			}
		} finally {
			setSubmitting(false);
		}
	};

	const handleManageOldKeyNext = async () => {
		try {
			const {oldKey} = await manageOldForm.validateFields();
			setSubmitting(true);
			try {
				const res = await vault.verifyKey({key: oldKey});
				if (res.code === 200) {
					setManageOldKey(oldKey);
					setManageStep("choose");
					await refreshStatus();
				} else {
					message.error(res.message || "密钥不正确");
					await refreshStatus();
				}
			} finally {
				setSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handleModifyKey = async () => {
		try {
			const values = await modifyForm.validateFields();
			setSubmitting(true);
			try {
				const res = await vault.modifyKey({
					oldKey: manageOldKey,
					newKey: values.newKey,
					confirmNewKey: values.confirmNewKey,
					hint: values.hint ?? "",
				});
				if (res.code === 200) {
					message.success("密钥已修改");
					closeKeyModal();
					notifyVaultStatusChanged();
					await refreshStatus();
				} else {
					message.error(res.message || "修改失败");
					if (res.message?.includes("不正确")) {
						setManageStep("oldKey");
						setManageOldKey("");
						manageOldForm.resetFields();
					}
				}
			} finally {
				setSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handleResetToDefault = async () => {
		setSubmitting(true);
		try {
			const res = await vault.resetToDefault({oldKey: manageOldKey});
			if (res.code === 200) {
				message.success("已重置为设备默认加密，加密信息已清空");
				closeKeyModal();
				notifyVaultStatusChanged();
				await refreshStatus();
			} else {
				message.error(res.message || "重置失败");
				if (res.message?.includes("不正确")) {
					setManageStep("oldKey");
					setManageOldKey("");
					manageOldForm.resetFields();
				}
			}
		} finally {
			setSubmitting(false);
		}
	};

	const showWipe = (status?.failCount ?? 0) >= 3;

	const trigger = (
		<Button
			type="primary"
			block
			icon={<LockOutlined />}
			onClick={openKeyModal}
			disabled={!status}
			className="app-sider-vault-btn"
		>
			{collapsed ? null : buttonLabel}
		</Button>
	);

	return (
		<div className="app-sider-vault">
			{collapsed ? (
				<Tooltip title={buttonLabel} placement="right">
					<span className="app-sider-vault-trigger">{trigger}</span>
				</Tooltip>
			) : (
				trigger
			)}

			<Modal
				title="设置密钥"
				open={keyModal === "set"}
				onCancel={closeKeyModal}
				onOk={() => void handleSetKey()}
				okText="确认"
				cancelText="取消"
				confirmLoading={submitting}
				destroyOnHidden
			>
				<Form form={setForm} layout="vertical" initialValues={{idleTimeout: 30, idleUnit: "minutes"}}>
					<Form.Item name="key" label="密钥" rules={[{required: true, min: 6, message: "密钥长度不能少于 6 位"}]}>
						<Input.Password placeholder="至少 6 位" />
					</Form.Item>
					<Form.Item
						name="confirmKey"
						label="确认密钥"
						dependencies={["key"]}
						rules={[
							{required: true, message: "请再次输入密钥"},
							({getFieldValue}) => ({
								validator(_, value) {
									if (!value || getFieldValue("key") === value) return Promise.resolve();
									return Promise.reject(new Error("两次输入的密钥不一致"));
								},
							}),
						]}
					>
						<Input.Password />
					</Form.Item>
					<Form.Item
						name="hint"
						label="密钥提示"
						extra="可选。提示会明文保存，请勿写入完整密钥。"
						rules={[{max: 64, message: "最多 64 个字符"}]}
					>
						<Input placeholder="例如：宠物名+年份" maxLength={64} allowClear />
					</Form.Item>
					<Form.Item label="不活跃超时">
						<Space.Compact style={{width: "100%"}}>
							<Form.Item
								name="idleTimeout"
								noStyle
								rules={[{required: true, type: "number", min: 1, message: "至少为 1"}]}
							>
								<InputNumber min={1} style={{width: "60%"}} />
							</Form.Item>
							<Form.Item name="idleUnit" noStyle rules={[{required: true}]}>
								<Select options={idleUnitOptions} style={{width: "40%"}} />
							</Form.Item>
						</Space.Compact>
					</Form.Item>
				</Form>
			</Modal>

			<VaultUnlockModal
				open={keyModal === "unlock"}
				onCancel={closeKeyModal}
				onUnlocked={() => {
					closeKeyModal();
					void refreshStatus();
				}}
			/>

			<Modal
				title="设置密钥"
				open={keyModal === "manage"}
				onCancel={closeKeyModal}
				footer={
					manageStep === "oldKey"
						? [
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
								<Button key="cancel" onClick={closeKeyModal}>
									取消
								</Button>,
								<Button key="next" type="primary" loading={submitting} onClick={() => void handleManageOldKeyNext()}>
									下一步
								</Button>,
							]
						: manageStep === "choose"
							? [
									<Button key="back" onClick={() => setManageStep("oldKey")}>
										返回
									</Button>,
									<Button key="cancel" onClick={closeKeyModal}>
										取消
									</Button>,
								]
							: [
									<Button key="back" onClick={() => setManageStep("choose")}>
										返回
									</Button>,
									<Button key="cancel" onClick={closeKeyModal}>
										取消
									</Button>,
									<Button key="ok" type="primary" loading={submitting} onClick={() => void handleModifyKey()}>
										确认修改
									</Button>,
								]
				}
				destroyOnHidden
			>
				{manageStep === "oldKey" && (
					<Form form={manageOldForm} layout="vertical">
						<Form.Item name="oldKey" label="原密钥" rules={[{required: true, message: "请输入原密钥"}]}>
							<Input.Password />
						</Form.Item>
						<Text type="secondary">验证原密钥后可修改密钥或重置为默认（重置将清空已存加密信息）。</Text>
					</Form>
				)}
				{manageStep === "choose" && (
					<Flex vertical gap="middle">
						<Text type="secondary">请选择操作</Text>
						<Button
							type="primary"
							block
							onClick={() => {
								modifyForm.setFieldsValue({hint: status?.keyHint ?? ""});
								setManageStep("modify");
							}}
						>
							修改密钥
						</Button>
						<Popconfirm
							title="确认重置密钥？"
							description="重置后将删除全部已保存的加密账号密码等凭据，并恢复为设备默认加密。此操作不可恢复。"
							okText="确认重置"
							cancelText="取消"
							okButtonProps={{danger: true}}
							onConfirm={() => void handleResetToDefault()}
						>
							<Button block danger loading={submitting}>
								重置密钥
							</Button>
						</Popconfirm>
					</Flex>
				)}
				{manageStep === "modify" && (
					<Form form={modifyForm} layout="vertical">
						<Form.Item
							name="newKey"
							label="新密钥"
							rules={[{required: true, min: 6, message: "密钥长度不能少于 6 位"}]}
						>
							<Input.Password placeholder="至少 6 位" />
						</Form.Item>
						<Form.Item
							name="confirmNewKey"
							label="确认新密钥"
							dependencies={["newKey"]}
							rules={[
								{required: true, message: "请再次输入新密钥"},
								({getFieldValue}) => ({
									validator(_, value) {
										if (!value || getFieldValue("newKey") === value) return Promise.resolve();
										return Promise.reject(new Error("两次输入的新密钥不一致"));
									},
								}),
							]}
						>
							<Input.Password />
						</Form.Item>
						<Form.Item
							name="hint"
							label="密钥提示"
							extra="可选。提示会明文保存，请勿写入完整密钥。留空并提交将清除提示。"
							rules={[{max: 64, message: "最多 64 个字符"}]}
						>
							<Input placeholder="例如：宠物名+年份" maxLength={64} allowClear />
						</Form.Item>
					</Form>
				)}
			</Modal>
		</div>
	);
}
