import {Button, Checkbox, Flex, Input, Typography} from "antd";
import {DeleteOutlined, PlusOutlined} from "@ant-design/icons";
import type {HttpKvItem} from "../../http/httpClient.ts";
import {VarHintInput} from "./VarHintInput.tsx";

const {Text} = Typography;

export type KvTableProps = {
	items: HttpKvItem[];
	onChange: (next: HttpKvItem[]) => void;
	varNames: string[];
	disabled?: boolean;
	keyReadOnly?: boolean;
	showRemark?: boolean;
	hideEnabled?: boolean;
	generated?: {key: string; value: string}[];
};

function emptyKv(): HttpKvItem[] {
	return [{key: "", value: "", enabled: true}];
}

export function KvTable({
	items,
	onChange,
	generated = [],
	disabled,
	keyReadOnly,
	showRemark,
	hideEnabled,
	varNames
}: KvTableProps) {
	const update = (index: number, patch: Partial<HttpKvItem>) => {
		onChange(items.map((row, i) => (i === index ? {...row, ...patch} : row)));
	};
	return (
		<div>
			{generated.map((row) => (
				<Flex key={`generated-${row.key}`} gap={8} align="center" style={{marginBottom: 8}}>
					<Checkbox checked disabled />
					<Input placeholder="Key" value={row.key} disabled />
					<Input placeholder="Value" value={row.value} disabled />
					<Text type="secondary" style={{flexShrink: 0}}>
						自动
					</Text>
				</Flex>
			))}
			{items.map((row, i) => (
				<Flex key={i} gap={8} align="center" style={{marginBottom: 8}}>
					{hideEnabled ? null : (
						<Checkbox
							checked={row.enabled !== false}
							disabled={disabled}
							onChange={(e) => update(i, {enabled: e.target.checked})}
						/>
					)}
					{keyReadOnly ? (
						<Input placeholder="Key" value={row.key} disabled style={{flex: 1}} />
					) : (
						<VarHintInput
							placeholder="Key"
							value={row.key}
							disabled={disabled}
							varNames={varNames}
							onChange={(key) => update(i, {key})}
							style={{flex: 1}}
						/>
					)}
					<VarHintInput
						placeholder="Value"
						value={row.value}
						disabled={disabled}
						varNames={varNames}
						onChange={(value) => update(i, {value})}
						style={{flex: 1}}
					/>
					{showRemark ? (
						<Input
							placeholder="备注"
							value={row.remark ?? ""}
							disabled={disabled}
							onChange={(e) => update(i, {remark: e.target.value})}
							style={{width: 140}}
						/>
					) : null}
					{keyReadOnly ? null : (
						<Button
							type="text"
							icon={<DeleteOutlined />}
							disabled={disabled}
							onClick={() => onChange(items.filter((_, idx) => idx !== i))}
						/>
					)}
				</Flex>
			))}
			{keyReadOnly ? null : (
				<Button
					type="dashed"
					block
					icon={<PlusOutlined />}
					disabled={disabled}
					onClick={() => onChange([...items, ...emptyKv()])}
				>
					添加
				</Button>
			)}
		</div>
	);
}
