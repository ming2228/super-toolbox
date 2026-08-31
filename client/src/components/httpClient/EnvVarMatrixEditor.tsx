import {Button, Collapse, Flex, Input, Typography} from "antd";
import {DeleteOutlined} from "@ant-design/icons";
import {envValuePlaceholder, type EnvVarMatrixRow} from "./envVarMatrix.ts";

type EnvInfo = {id: string; name: string};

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
						environments.map((env) => (
							<Flex key={env.id} gap={8} align="center" className="http-client-env-var-env-row">
								<Typography.Text className="http-client-env-var-env-name" type="secondary">
									{env.name}
								</Typography.Text>
								<Input
									placeholder={envValuePlaceholder(row.defaultValue)}
									value={row.values[env.id] ?? ""}
									onChange={(e) =>
										patchRow(row.uid, {
											values: {...row.values, [env.id]: e.target.value}
										})
									}
								/>
							</Flex>
						))
					)
			}))}
		/>
	);
}
