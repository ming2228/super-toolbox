import {hasPendingHttpSave} from "../components/httpClient/workspaceSave.ts";
import {applyBatchRename, canRename, emitDataImportSuccess, initialImportActions, rowKey} from "../utils/dataImport.ts";
import {saveDownload} from "../utils/saveDownload.ts";
import {useEffect, useState} from "react";
import {ImportReceipt, commitSource} from "../http/importReceipt.ts";
import {
	Button,
	Checkbox,
	Flex,
	Form,
	Input,
	Modal,
	Radio,
	Table,
	Tooltip,
	Upload,
	message,
} from "antd";
import {ExportOutlined, ImportOutlined, UploadOutlined} from "@ant-design/icons";
import type {UploadFile} from "antd/es/upload/interface";
import dataShare, {
	type ShareAction,
	type ShareCategory,
	type ShareDecision,
	type ShareEnvelope,
	type SharePreviewItem,
} from "../http/dataShare.ts";

const CATEGORY_OPTIONS: {label: string; value: ShareCategory}[] = [
	{label: "JSON 编辑器", value: "json"},
	{label: "快速 SQL", value: "sql"},
	{label: "Redis 连接", value: "redis"},
	{label: "COS 连接", value: "cos"},
	{label: "MySQL 连接", value: "mysql"},
	{label: "HTTP 客户端", value: "http"},
];

const CATEGORY_LABEL: Record<ShareCategory, string> = {
	json: "JSON 编辑器",
	sql: "快速 SQL",
	redis: "Redis 连接",
	cos: "COS 连接",
	mysql: "MySQL 连接",
	http: "HTTP 客户端",
};

const CONFLICT_ACTIONS: {label: string; value: Exclude<ShareAction, "create">}[] = [
	{label: "跳过", value: "skip"},
	{label: "覆盖", value: "overwrite"},
	{label: "改名", value: "rename"},
];

const HTTP_CONFLICT_ACTIONS = [
	{label: "跳过", value: "skip"},
	{label: "整体覆盖", value: "overwrite"},
];

function httpSavePending() {
	if (!hasPendingHttpSave()) return false;
	message.warning("HTTP 客户端正在保存，请稍后重试");
	return true;
}

const SHARE_KEY_MIN_LEN = 6;

function showShareError(res: {message?: string}, fallback: string) {
	message.error(res.message || fallback);
}

type ExportForm = {
	categories: ShareCategory[];
	shareKey: string;
	confirmShareKey: string;
};

function downloadNtshare(envelope: ShareEnvelope) {
	const blob = new Blob([JSON.stringify(envelope)], {type: "application/json;charset=utf-8"});
	return saveDownload(blob, "super-toolbox.ntshare");
}

export function DataShareButtons({collapsed}: {collapsed: boolean}) {
	const [modal, contextHolder] = Modal.useModal();
	const [exportOpen, setExportOpen] = useState(false);
	const [receipt] = useState(() => new ImportReceipt(dataShare.cancelShare));
	useEffect(() => receipt.cancel, [receipt]);
	const [importOpen, setImportOpen] = useState(false);
	const [exportSubmitting, setExportSubmitting] = useState(false);
	const [importSubmitting, setImportSubmitting] = useState(false);
	const [importStep, setImportStep] = useState<1 | 2>(1);
	const [envelope, setEnvelope] = useState<ShareEnvelope | null>(null);
	const [fileList, setFileList] = useState<UploadFile[]>([]);
	const [previewItems, setPreviewItems] = useState<SharePreviewItem[]>([]);
	const [actions, setActions] = useState<Record<string, ShareAction>>({});
	const [commonSuffix, setCommonSuffix] = useState("");
	const [importShareKey, setImportShareKey] = useState("");

	const [exportForm] = Form.useForm<ExportForm>();
	const exportCategories = Form.useWatch("categories", exportForm);
	const [importForm] = Form.useForm<{shareKey: string}>();

	const closeExport = () => {
		setExportOpen(false);
		exportForm.resetFields();
	};

	const closeImport = () => {
		receipt.cancel();
		setImportOpen(false);
		setImportStep(1);
		setEnvelope(null);
		setFileList([]);
		setPreviewItems([]);
		setActions({});
		setCommonSuffix("");
		setImportShareKey("");
		importForm.resetFields();
	};

	const handleExport = async () => {
		try {
			const values = await exportForm.validateFields();
			if (values.categories.includes("http") && httpSavePending()) return;
			setExportSubmitting(true);
			try {
				const res = await dataShare.exportShare({
					categories: values.categories,
					shareKey: values.shareKey,
					confirmShareKey: values.confirmShareKey,
				});
				if (res.code === 200 && res.result) {
					const status = await downloadNtshare(res.result);
					if (status === "failed") return;
					if (status === "browser") message.success("已导出");
					closeExport();
				} else if (res.code === 200) {
					message.info("所选类别暂无可导出的数据");
				} else {
					showShareError(res, "导出失败");
				}
			} finally {
				setExportSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const handlePreview = async () => {
		try {
			const {shareKey} = await importForm.validateFields();
			const file = fileList[0]?.originFileObj;
			if (!file) {
				message.error("请选择分享文件");
				return;
			}
			setImportSubmitting(true);
			try {
				const accept = receipt.begin();
				let selected: ShareEnvelope;
				try {
					selected = JSON.parse(await file.text());
				} catch {
					message.error("无法读取或解析分享文件");
					return;
				}
				const res = await dataShare.previewShare({envelope: selected, shareKey});
				if (!accept(res.result?.importReceipt)) return;
				if (res.code === 200 && res.result) {
					const items = res.result.items;
					if (!items.length) {
						receipt.cancel();
						message.info("分享文件中没有可导入的数据");
						return;
					}
					setEnvelope(selected);
					setPreviewItems(items);
					setActions(initialImportActions(items));
					setImportShareKey(shareKey);
					setImportStep(2);
				} else {
					showShareError(res, "预览失败");
				}
			} finally {
				setImportSubmitting(false);
			}
		} catch {
			// validation failed
		}
	};

	const applySuffixToRenames = () => {
		setActions(prev => applyBatchRename(previewItems, prev));
	};

	const handleCommit = async () => {
		if (!envelope) return;
		const decisions: ShareDecision[] = [];
		for (const item of previewItems) {
			const action = actions[rowKey(item)] ?? (item.conflict ? "skip" : "create");
			if (action === "rename") {
				if (!commonSuffix.trim()) {
					message.error("请填写改名后缀");
					return;
				}
				decisions.push({kind: item.kind, sourceId: item.sourceId, action, suffix: commonSuffix});
			} else {
				decisions.push({kind: item.kind, sourceId: item.sourceId, action});
			}
		}
		if (decisions.every(item => item.action === "skip")) {
			message.info("已跳过所有项目");
			closeImport();
			return;
		}
		setImportSubmitting(true);
		try {
			const http = decisions.find(item => item.kind === "http" && item.action !== "skip");
			if (http) {
				const overwrite = http.action === "overwrite";
				const confirmed = await modal.confirm({
					title: overwrite ? "整体覆盖 HTTP 客户端工作区？" : "导入 HTTP 客户端工作区？",
					content: (
						<>
							{overwrite && <p>现有集合、环境变量、Cookie、历史记录和压测数据将全部替换，无法撤销。</p>}
							<p>所有 HTTP 标签页将关闭，未保存的编辑将丢失。请先停止正在运行的请求、循环和压测。</p>
						</>
					),
					okText: overwrite ? "确认整体覆盖" : "确认导入",
					okButtonProps: {danger: overwrite},
					cancelText: "取消",
				});
				if (!confirmed || httpSavePending()) return;
			}
			const res = await dataShare.commitShare({
				...commitSource(receipt.consume(), {envelope}),
				shareKey: importShareKey,
				decisions,
			});
			if (res.code === 200) {
				emitDataImportSuccess(decisions, previewItems);
				message.success("导入成功");
				closeImport();
			} else {
				if (res.code === 410) setImportStep(1);
				showShareError(res, "导入失败");
			}
		} finally {
			setImportSubmitting(false);
		}
	};

	return (
		<>
			{contextHolder}
			<Tooltip title="导出" placement={collapsed ? "right" : "top"}>
				<Button type="text" aria-label="导出" icon={<ExportOutlined />} onClick={() => setExportOpen(true)} />
			</Tooltip>
			<Tooltip title="导入" placement={collapsed ? "right" : "top"}>
				<Button type="text" aria-label="导入" icon={<ImportOutlined />} onClick={() => setImportOpen(true)} />
			</Tooltip>

			<Modal
				title="导出"
				open={exportOpen}
				onCancel={closeExport}
				onOk={() => void handleExport()}
				okText="导出"
				cancelText="取消"
				confirmLoading={exportSubmitting}
				destroyOnHidden
			>
				<Form form={exportForm} layout="vertical">
					<Form.Item
						name="categories"
						label="类别"
						extra={
							<>
								{exportCategories?.includes("mysql") && (
									<div>备份会包含 MySQL 密码和已保存的 SSH 密码或私钥。请妥善保管文件和分享密钥。</div>
								)}
								{exportCategories?.includes("http") && (
									<div>HTTP 备份包含已保存的认证凭据、环境变量、Cookie 和历史响应等敏感数据。请妥善保管文件和分享密钥。</div>
								)}
							</>
						}
						rules={[{required: true, type: "array", min: 1, message: "请至少选择一个类别"}]}
					>
						<Checkbox.Group options={CATEGORY_OPTIONS} />
					</Form.Item>
					<Form.Item
						name="shareKey"
						label="分享密钥"
						rules={[{required: true, min: SHARE_KEY_MIN_LEN, message: `密钥长度不能少于 ${SHARE_KEY_MIN_LEN} 位`}]}
					>
						<Input.Password placeholder={`至少 ${SHARE_KEY_MIN_LEN} 位`} />
					</Form.Item>
					<Form.Item
						name="confirmShareKey"
						label="确认分享密钥"
						dependencies={["shareKey"]}
						rules={[
							{required: true, message: "请再次输入分享密钥"},
							({getFieldValue}) => ({
								validator(_, value) {
									if (!value || getFieldValue("shareKey") === value) return Promise.resolve();
									return Promise.reject(new Error("两次输入的分享密钥不一致"));
								},
							}),
						]}
					>
						<Input.Password />
					</Form.Item>
				</Form>
			</Modal>

			<Modal
				title="导入"
				open={importOpen}
				onCancel={() => { if (!importSubmitting) closeImport(); }}
				width={importStep === 2 ? 800 : 520}
				destroyOnHidden
				footer={
					importStep === 1
						? [
								<Button key="cancel" disabled={importSubmitting} onClick={closeImport}>
									取消
								</Button>,
								<Button key="next" type="primary" loading={importSubmitting} onClick={() => void handlePreview()}>
									下一步
								</Button>,
							]
						: [
								<Button key="back" disabled={importSubmitting} onClick={() => { receipt.cancel(); setImportStep(1); }}>
									上一步
								</Button>,
								<Button key="cancel" disabled={importSubmitting} onClick={closeImport}>
									取消
								</Button>,
								<Button key="ok" type="primary" loading={importSubmitting} onClick={() => void handleCommit()}>
									提交
								</Button>,
							]
				}
			>
				{importStep === 1 ? (
					<Form form={importForm} layout="vertical">
						<Form.Item label="分享文件" required>
							<Upload
								accept=".ntshare,application/json"
								maxCount={1}
								fileList={fileList}
								disabled={importSubmitting}
								beforeUpload={(file) => {
									setEnvelope(null);
									setFileList([{uid: file.uid, name: file.name, originFileObj: file}]);
									return false;
								}}
								onRemove={() => {
									setEnvelope(null);
									setFileList([]);
								}}
							>
								<Button icon={<UploadOutlined />}>选择文件</Button>
							</Upload>
						</Form.Item>
						<Form.Item
							name="shareKey"
							label="分享密钥"
							rules={[{required: true, min: SHARE_KEY_MIN_LEN, message: `密钥长度不能少于 ${SHARE_KEY_MIN_LEN} 位`}]}
						>
							<Input.Password placeholder={`至少 ${SHARE_KEY_MIN_LEN} 位`} />
						</Form.Item>
					</Form>
				) : (
					<Flex vertical gap={12}>
						{previewItems.some(canRename) && (
							<Flex gap={8}>
								<Input
									disabled={importSubmitting}
									placeholder="公共后缀"
									value={commonSuffix}
									onChange={(e) => setCommonSuffix(e.target.value)}
								/>
								<Button disabled={importSubmitting} onClick={applySuffixToRenames}>应用到所有改名</Button>
							</Flex>
						)}
						<Table
							size="small"
							rowKey={rowKey}
							pagination={false}
							scroll={{y: 360}}
							dataSource={previewItems}
							columns={[
								{
									title: "名称",
									dataIndex: "name",
									render: (name: string, item: SharePreviewItem) => (
										<div style={{overflowWrap: "anywhere"}}>
											{name}
											{item.summary && <div>{item.summary}</div>}
										</div>
									),
								},
								{
									title: "类别",
									dataIndex: "kind",
									width: 120,
									render: (kind: ShareCategory) => CATEGORY_LABEL[kind],
								},
								{
									title: "冲突否",
									dataIndex: "conflict",
									width: 80,
									render: (conflict: boolean) => (conflict ? "是" : "否"),
								},
								{
									title: "操作",
									width: 240,
									render: (_: unknown, item: SharePreviewItem) =>
										item.conflict ? (
											<Radio.Group
												size="small"
												value={actions[rowKey(item)]}
												disabled={importSubmitting}
												options={item.kind === "http" ? HTTP_CONFLICT_ACTIONS : CONFLICT_ACTIONS}
												onChange={(e) =>
													setActions((prev) => ({...prev, [rowKey(item)]: e.target.value}))
												}
											/>
										) : (
											"新建"
										),
								},
							]}
						/>
					</Flex>
				)}
			</Modal>
		</>
	);
}
