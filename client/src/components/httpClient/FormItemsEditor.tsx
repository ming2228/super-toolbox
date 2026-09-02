import {Button, Checkbox, Flex, Select, Typography, Upload} from "antd";
import {DeleteOutlined, PlusOutlined, UploadOutlined} from "@ant-design/icons";
import type {HttpFormItem} from "../../http/httpClient.ts";
import {VarHintInput} from "./VarHintInput.tsx";
import {emptyFormItem} from "./formItems.ts";

const {Text} = Typography;

export type FormItemsEditorProps = {
	items: HttpFormItem[];
	onChange: (next: HttpFormItem[]) => void;
	varNames: string[];
	showKind: boolean;
	files: Record<string, File>;
	onPickFile: (id: string, file: File | null) => void;
	disabled?: boolean;
};

export function FormItemsEditor({
	items,
	onChange,
	varNames,
	showKind,
	files,
	onPickFile,
	disabled
}: FormItemsEditorProps) {
	const update = (index: number, patch: Partial<HttpFormItem>) => {
		onChange(items.map((row, i) => (i === index ? {...row, ...patch} : row)));
	};

	return (
		<div>
			{items.map((row, i) => {
				const picked = files[row.id];
				return (
					<Flex key={row.id} gap={8} align="center" style={{marginBottom: 8}}>
						<Checkbox
							checked={row.enabled !== false}
							disabled={disabled}
							onChange={(e) => update(i, {enabled: e.target.checked})}
						/>
						{showKind ? (
							<Select
								value={row.kind}
								disabled={disabled}
								style={{width: 88}}
								options={[
									{value: "text", label: "文本"},
									{value: "file", label: "文件"}
								]}
								onChange={(kind: "text" | "file") => {
									if (kind === "file") {
										update(i, {kind, value: ""});
									} else {
										onPickFile(row.id, null);
										update(i, {kind, value: ""});
									}
								}}
							/>
						) : null}
						<VarHintInput
							placeholder="Key"
							value={row.key}
							disabled={disabled}
							varNames={varNames}
							onChange={(key) => update(i, {key})}
							style={{flex: 1}}
						/>
						{showKind && row.kind === "file" ? (
							<Flex gap={8} align="center" style={{flex: 1, minWidth: 0}}>
								<Upload
									showUploadList={false}
									disabled={disabled}
									beforeUpload={(file) => {
										onPickFile(row.id, file);
										return false;
									}}
								>
									<Button icon={<UploadOutlined />} disabled={disabled}>
										选择文件
									</Button>
								</Upload>
								<Text type="secondary" ellipsis style={{flex: 1, minWidth: 0}}>
									{picked ? picked.name : "未选择文件"}
								</Text>
								{picked ? (
									<Button
										type="text"
										icon={<DeleteOutlined />}
										disabled={disabled}
										onClick={() => onPickFile(row.id, null)}
									/>
								) : null}
							</Flex>
						) : (
							<VarHintInput
								placeholder="Value"
								value={row.value}
								disabled={disabled}
								varNames={varNames}
								onChange={(value) => update(i, {value})}
								style={{flex: 1}}
							/>
						)}
						<Button
							type="text"
							icon={<DeleteOutlined />}
							disabled={disabled}
							onClick={() => {
								onPickFile(row.id, null);
								onChange(items.filter((_, idx) => idx !== i));
							}}
						/>
					</Flex>
				);
			})}
			<Button
				type="dashed"
				block
				icon={<PlusOutlined />}
				disabled={disabled}
				onClick={() => onChange([...items, emptyFormItem()])}
			>
				添加
			</Button>
		</div>
	);
}
