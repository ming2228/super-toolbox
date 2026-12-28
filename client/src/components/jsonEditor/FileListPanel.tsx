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
	Typography,
	type MenuProps
} from "antd";
import {
	DeleteOutlined,
	DownloadOutlined,
	EditOutlined,
	FileAddOutlined,
	UploadOutlined
} from "@ant-design/icons";
import type {JsonEditorFile} from "../../utils/jsonFile.ts";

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
	onImportFiles: (files: FileList | File[]) => void;
	onRename: (id: string, name: string) => void;
	onDelete: (id: string) => void;
	onExport: (id: string) => void;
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
	onImportFiles,
	onRename,
	onDelete,
	onExport,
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
		{key: "rename", icon: <EditOutlined />, label: "重命名", onClick: () => openRename(file)},
		{key: "export", icon: <DownloadOutlined />, label: "导出", onClick: () => onExport(file.id)},
		{
			key: "delete",
			icon: <DeleteOutlined />,
			label: "删除",
			danger: true,
			onClick: () => {
				Modal.confirm({
					title: `删除 ${file.name}？`,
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
						onClick={() => inputRef.current?.click()}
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
				<Typography.Text type="secondary" title="仅统计已保存的文件内容，不含数据库及索引等额外磁盘开销">
					{files.length} 个文件 · 已存内容 {contentSize(totalBytes(files))}
				</Typography.Text>
			</Space>
			<List
				className="json-editor-file-list flex-1"
				dataSource={files}
				renderItem={(file) => (
					<List.Item
						className={file.id === activeFileId ? "json-editor-file-item active" : "json-editor-file-item"}
						onClick={() => onSelect(file.id)}
					>
						<Flex align="center" gap="small" style={{width: "100%", minWidth: 0}}>
							{dirtyIds.has(file.id) && (
								<span className="json-editor-dirty-dot" title="未保存" />
							)}
							<Typography.Text ellipsis title={file.name} style={{flex: 1, minWidth: 0}}>
								{file.name}
							</Typography.Text>
							<Typography.Text type="secondary" style={{fontSize: 12, whiteSpace: "nowrap"}}>
								{contentSize(fileBytes(file))}
							</Typography.Text>
							<Dropdown menu={{items: menuFor(file)}} trigger={["click"]}>
								<Button type="text" size="small" onClick={(e) => e.stopPropagation()}>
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
