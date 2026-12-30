import {useRef, useState} from "react";
import {
	Button,
	Dropdown,
	Flex,
	Input,
	List,
	Modal,
	Space,
	Spin,
	Tooltip,
	Typography,
	type MenuProps
} from "antd";
import {
	CloudOutlined,
	CloudUploadOutlined,
	HddOutlined,
	HourglassOutlined,
	DeleteOutlined,
	DownloadOutlined,
	EditOutlined,
	FileAddOutlined,
	UploadOutlined
} from "@ant-design/icons";
import type {JsonEditorFile} from "../../utils/jsonFile.ts";

function FileSource({local}: Pick<JsonEditorFile, "local">) {
	const [Icon, label, color, hint] = local === "memory"
		? [HourglassOutlined, "临时文件", "#ffc35c", "刷新后丢失，请及时导出或上传云端。"] as const
		: local
			? [HddOutlined, "本地文件", "#b2bdc9", local === "handle"
				? "重新打开需要文件读取权限。拒绝授权或文件丢失将移除本地记录及修改。"
				: "关联本地原始文件，修改需手动保存。"] as const
			: [CloudOutlined, "云端文件", "#82baff", "已存储到服务端，支持自动保存。"] as const;
	return (
		<Tooltip title={label + " · " + hint}>
			<Icon aria-label={label} style={{fontSize: 16, color, flexShrink: 0}} />
		</Tooltip>
	);
}

function fileBytes(file: JsonEditorFile) {
	return file.large?.bytes ?? file.bytes;
}

function totalBytes(files: JsonEditorFile[]) {
	let total = 0;
	for (const file of files) {
		const bytes = fileBytes(file);
		if (bytes === undefined) return undefined;
		total += bytes;
	}
	return total;
}

function contentSize(bytes: number | undefined) {
	if (bytes === undefined) return "—";
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	let size = bytes;
	let index = 0;
	while (size >= 1024 && index < units.length - 1) {
		size /= 1024;
		index++;
	}
	return `${Number(size.toFixed(2))} ${units[index]}`;
}

interface Props {
	files: JsonEditorFile[];
	activeFileId: string | null;
	dirtyIds: Set<string>;
	importing: boolean;
	importLabel?: string;
	onSelect: (id: string) => void;
	onNew: () => void;
	onPick?: () => void;
	onImportFiles: (files: FileList | File[]) => void;
	onRename: (id: string, name: string) => void;
	onDelete: (id: string) => void;
	onExport: (id: string) => void;
	onUpload: (file: JsonEditorFile) => void;
	uploadingId: string | null;
	onClearAll: () => void;
}

export default function FileListPanel({
	files,
	activeFileId,
	dirtyIds,
	importing,
	importLabel,
	onSelect,
	onNew,
	onPick,
	onImportFiles,
	onRename,
	onDelete,
	onExport,
	onUpload,
	uploadingId,
	onClearAll
}: Props) {
	const inputRef = useRef<HTMLInputElement>(null);
	const [dragOver, setDragOver] = useState(false);
	const [renameId, setRenameId] = useState<string | null>(null);
	const [renameValue, setRenameValue] = useState("");

	const openRename = (file: JsonEditorFile) => {
		setRenameId(file.id);
		setRenameValue(file.name);
	};

	const submitRename = () => {
		if (renameId && renameValue.trim()) {
			onRename(renameId, renameValue.trim());
		}
		setRenameId(null);
	};

	const menuFor = (file: JsonEditorFile): MenuProps["items"] => [
		file.local === "memory" ? {
			key: "upload", icon: <CloudUploadOutlined />, label: "上传云端", disabled: importing || !!uploadingId,
			onClick: ({domEvent}) => {
				domEvent.stopPropagation();
				onUpload(file);
			}
		} : null,
		file.local ? null : {key: "rename", icon: <EditOutlined />, label: "重命名", onClick: () => openRename(file)},
		file.local && file.id!==activeFileId ? null : {key: "export", icon: <DownloadOutlined />, label: "导出", onClick: () => onExport(file.id)},
		{
			key: "delete",
			icon: <DeleteOutlined />,
			label: "删除",
			danger: true,
			onClick: () => {
				Modal.confirm({
					title: `删除 ${file.name}？`,
					content: file.local ? "仅移除本地记录和修改，不会删除原始文件。" : undefined,
					onOk: () => onDelete(file.id)
				});
			}
		}
	];

	return (
		<Flex
			vertical
			className={`json-editor-file-panel shrink-0${dragOver ? " json-editor-file-panel--drag" : ""}`}
			onDragOver={(e) => {
				e.preventDefault();
				setDragOver(true);
			}}
			onDragLeave={() => setDragOver(false)}
			onDrop={(e) => {
				e.preventDefault();
				setDragOver(false);
				if (e.dataTransfer.files.length > 0) {
					onImportFiles(e.dataTransfer.files);
				}
			}}
		>
			<Space orientation="vertical" style={{width: "100%"}} size="small">
				<Space wrap>
					<Button type="primary" icon={<FileAddOutlined />} onClick={onNew} disabled={importing}>
						新建
					</Button>
					<Button
						icon={<UploadOutlined />}
						disabled={importing}
						onClick={onPick ?? (() => inputRef.current?.click())}
					>
						导入
					</Button>
					<input
						ref={inputRef}
						type="file"
						accept=".json,application/json"
						multiple
						hidden
						onChange={(e) => {
							if (e.target.files?.length) onImportFiles(e.target.files);
							e.target.value = "";
						}}
					/>
				</Space>
				{importing && (
					<Flex align="center" gap="small">
						<Spin size="small" />
						<Typography.Text type="secondary">{importLabel ?? "正在导入…"}</Typography.Text>
					</Flex>
				)}
				<Button
					type="link"
					danger
					disabled={files.length === 0 || importing}
					onClick={() => {
						Modal.confirm({
							title: "清空全部文件？",
							content: "此操作不可恢复",
							okType: "danger",
							onOk: onClearAll
						});
					}}
				>
					清空全部
				</Button>
				<Typography.Text type="secondary" title="文件内容合计，含本地原文件，不代表实际存储占用">
					{files.length} 个文件 · {files.some(f=>f.local) ? "合计" : "已存内容"} {contentSize(totalBytes(files))}
				</Typography.Text>
			</Space>
			<List
				className="json-editor-file-list flex-1"
				rowKey="id" dataSource={files}
				renderItem={(file) => (
					<List.Item
						className={file.id === activeFileId ? "json-editor-file-item active" : "json-editor-file-item"}
						onClick={() => onSelect(file.id)}
					>
						<Flex align="center" gap="small" style={{width: "100%", minWidth: 0}}>
							<FileSource local={file.local} />
							{dirtyIds.has(file.id) && (
								<span className="json-editor-dirty-dot" title="未保存" />
							)}
							<Typography.Text ellipsis title={file.name + " · " + new Date(file.updatedAt).toLocaleString()} style={{flex: 1, minWidth: 0}}>
								{file.name}
							</Typography.Text>
							<Typography.Text type="secondary" style={{fontSize: 12, whiteSpace: "nowrap"}}>
								{contentSize(fileBytes(file))}
							</Typography.Text>
							<Dropdown menu={{items: menuFor(file)}} trigger={["click"]}>
								<Button type="text" size="small" loading={uploadingId === file.id} onClick={(e) => e.stopPropagation()}>
									⋯
								</Button>
							</Dropdown>
						</Flex>
					</List.Item>
				)}
			/>
			<Modal
				title="重命名"
				open={renameId !== null}
				onOk={submitRename}
				onCancel={() => setRenameId(null)}
			>
				<Input
					value={renameValue}
					onChange={(e) => setRenameValue(e.target.value)}
					onPressEnter={submitRename}
				/>
			</Modal>
		</Flex>
	);
}
