import {Button, Checkbox, Collapse, Flex, Input, Typography} from "antd";
import {DeleteOutlined} from "@ant-design/icons";
import {envValuePlaceholder, type EnvVarMatrixRow} from "./envVarMatrix.ts";

type EnvInfo = {id: string; name: string; shared?: boolean};

type Props = {
	environments: EnvInfo[];
	rows: EnvVarMatrixRow[];
	expandedKeys: string[];
	onExpandedKeysChange: (keys: string[]) => void;
	onChange: (rows: EnvVarMatrixRow[]) => void;
};

export function EnvVarMatrixEditor({
	environments,
	rows,
	expandedKeys,
	onExpandedKeysChange,
	onChange
}: Props) {
	const patchRow = (uid: string, patch: Partial<EnvVarMatrixRow>) => {
		onChange(rows.map((r) => (r.uid === uid ? {...r, ...patch} : r)));
	};

	return (
		<Collapse
			className="http-client-env-var-collapse"
			activeKey={expandedKeys}
			onChange={(keys) => onExpandedKeysChange(Array.isArray(keys) ? keys.map(String) : [String(keys)])}
			items={rows.map((row) => ({
				key: row.uid,
				label: (
					<Flex
						gap={8}
						className="http-client-env-var-head"
						onClick={(e) => e.stopPropagation()}
						onMouseDown={(e) => e.stopPropagation()}
					>
						<Input
							className="http-client-env-var-key"
							placeholder="变量名"
							value={row.key}
							onChange={(e) => patchRow(row.uid, {key: e.target.value})}
						/>
						<Input
							className="http-client-env-var-default"
							placeholder="默认值"
							value={row.defaultValue}
							onChange={(e) => patchRow(row.uid, {defaultValue: e.target.value})}
						/>
					</Flex>
				),
				extra: (
					<span onClick={(e) => e.stopPropagation()}>
						<Button
							type="text"
							icon={<DeleteOutlined />}
							onClick={() => onChange(rows.filter((r) => r.uid !== row.uid))}
						/>
					</span>
				),
				children:
					environments.length === 0 ? (
						<Typography.Text type="secondary">请先添加环境</Typography.Text>
					) : (
						environments.map(({id, name, shared}) => {
							const hasBase = Object.hasOwn(row.baseValues ?? {}, id);
							const hidden = row.hidden?.[id] ?? false;
							const override = row.overridden?.[id] ?? false;
							const base = hidden && shared ? "加密数据" : row.baseValues?.[id] || "空字符串";
							return (
								<Flex key={id} gap={8} align="center" className="http-client-env-var-env-row">
									<Typography.Text className="http-client-env-var-env-name" type="secondary">
										{shared && "共享 · "}{name}
									</Typography.Text>
									<Flex vertical flex={1} style={{minWidth: 0}}>
										{hasBase && <Typography.Text type="secondary" ellipsis={{tooltip: true}}>
											{shared ? "共享版本" : "个人运行值覆盖了草稿"} · {base}
										</Typography.Text>}
										<Input
											placeholder={shared ? (override ? "个人覆盖（空字符串）" : "使用共享版本") : envValuePlaceholder(row.defaultValue)}
											value={row.values[id] ?? ""}
											onChange={(e) =>
												patchRow(row.uid, {
													values: {...row.values, [id]: e.target.value},
													overridden: {...row.overridden, [id]: true}
												})
											}
										/>
									</Flex>
									{(shared || hasBase) && (
										<Button disabled={!override} onClick={() => patchRow(row.uid, {
											values: {...row.values, [id]: row.baseValues?.[id] ?? ""},
											overridden: {...row.overridden, [id]: false}
										})}>
											{shared ? "恢复共享值" : "清除运行值"}
										</Button>
									)}
									{!shared && (
										<Checkbox checked={hidden} onChange={(e) => patchRow(row.uid, {
											hidden: {...row.hidden, [id]: e.target.checked}
										})}>
											发布时隐藏
										</Checkbox>
									)}
								</Flex>
							);
						})
					)
			}))}
		/>
	);
}
