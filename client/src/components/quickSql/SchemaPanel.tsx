import {useEffect, useRef, useState} from "react";
import {Button, Input, Popconfirm, Tabs, message} from "antd";
import {ReloadOutlined} from "@ant-design/icons";
import quickSql, {type SqlProjectDetail, type SqlSchema} from "../../http/quickSql.ts";
import {isVaultLockedMessage} from "../../utils/vaultLocked.ts";
import SchemaForm from "./SchemaForm.tsx";

const SCHEMA_SAVE_DEBOUNCE_MS = 300;

type SchemaTab = "form" | "ddl";

export type SchemaPanelProps = {
	project: SqlProjectDetail;
	/** 结构变更（表单 PUT schema / 应用 DDL / 刷新结构）成功后，把最新详情同步回外层项目状态。 */
	onProjectUpdate: (project: SqlProjectDetail) => void;
	/** 操作因 vault 未解锁失败时调用；由外层弹出 VaultUnlockModal，解锁成功后调用 retry 重试原操作。 */
	onNeedVaultUnlock: (retry: () => Promise<void>) => void;
};

/**
 * 表结构面板：自定义项目在“表单”Tab 编辑并 300ms 防抖 PUT /schema；切到“DDL”Tab 时
 * 用服务端返回的 `ddl`（schemaToDdl 生成）填充只读展示，点击“应用到结构”POST /parse-ddl。
 * 连接数据库项目两个 Tab 均只读，仅能通过“刷新结构”重新introspect。
 *
 * 依赖调用方在切换项目时以 `key={project.id}` 重建本组件，本地表单/DDL 编辑态无需跨项目手动重置。
 */
export default function SchemaPanel({project, onProjectUpdate, onNeedVaultUnlock}: SchemaPanelProps) {
	const readOnly = project.source === "connection";

	const [activeTab, setActiveTab] = useState<SchemaTab>("form");
	const [formSchema, setFormSchema] = useState<SqlSchema>(project.schema);
	const [ddlText, setDdlText] = useState<string>(project.ddl);
	const [refreshing, setRefreshing] = useState(false);
	const [applying, setApplying] = useState(false);

	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingSchemaRef = useRef<SqlSchema | null>(null);

	// 连接数据库项目的 schema/ddl 完全由服务端 introspect 决定；刷新结构后同步到本地只读展示。
	useEffect(() => {
		if (!readOnly) return;
		setFormSchema(project.schema);
		setDdlText(project.ddl);
	}, [readOnly, project.schema, project.ddl]);

	useEffect(() => {
		return () => {
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
			// best-effort：组件因切换项目被卸载时，把尚未落盘的修改发出去（不等待结果）。
			if (pendingSchemaRef.current) {
				void quickSql.putSchema(project.id, pendingSchemaRef.current);
			}
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const saveSchema = async (schema: SqlSchema) => {
		try {
			const res = await quickSql.putSchema(project.id, schema);
			pendingSchemaRef.current = null;
			if (res.code === 200 && res.result) {
				onProjectUpdate(res.result);
			} else {
				message.error(res.message || "保存结构失败");
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "保存结构失败");
		}
	};

	const handleFormChange = (schema: SqlSchema) => {
		setFormSchema(schema);
		if (readOnly || activeTab !== "form") return;
		pendingSchemaRef.current = schema;
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		saveTimerRef.current = setTimeout(() => {
			saveTimerRef.current = null;
			void saveSchema(schema);
		}, SCHEMA_SAVE_DEBOUNCE_MS);
	};

	const handleTabChange = (key: string) => {
		const nextTab = key as SchemaTab;
		if (nextTab === "ddl") setDdlText(project.ddl);
		setActiveTab(nextTab);
	};

	const handleApplyDdl = async () => {
		setApplying(true);
		try {
			const res = await quickSql.parseDdl(project.id, ddlText);
			if (res.code === 200 && res.result) {
				message.success("已应用到结构");
				onProjectUpdate(res.result);
				setFormSchema(res.result.schema);
			} else {
				message.error(res.message || "DDL 解析失败");
			}
		} catch (e) {
			message.error(e instanceof Error ? e.message : "DDL 解析失败");
		} finally {
			setApplying(false);
		}
	};

	const handleRefreshSchema = async () => {
		setRefreshing(true);
		try {
			const res = await quickSql.refreshSchema(project.id);
			if (res.code === 200 && res.result) {
				message.success("已刷新结构");
				onProjectUpdate(res.result);
				return;
			}
			const msg = res.message || "刷新结构失败";
			if (isVaultLockedMessage(msg)) {
				onNeedVaultUnlock(handleRefreshSchema);
			} else {
				message.error(msg);
			}
		} catch (e) {
			const msg = e instanceof Error ? e.message : "刷新结构失败";
			if (isVaultLockedMessage(msg)) {
				onNeedVaultUnlock(handleRefreshSchema);
			} else {
				message.error(msg);
			}
		} finally {
			setRefreshing(false);
		}
	};

	const extra = readOnly ? (
		<Popconfirm
			title="重新从数据库连接读取表结构？"
			okText="刷新"
			cancelText="取消"
			onConfirm={() => void handleRefreshSchema()}
		>
			<Button size="small" icon={<ReloadOutlined />} loading={refreshing}>
				刷新结构
			</Button>
		</Popconfirm>
	) : activeTab === "ddl" ? (
		<Button size="small" type="primary" loading={applying} onClick={() => void handleApplyDdl()}>
			应用到结构
		</Button>
	) : null;

	return (
		<div className="quick-sql-schema-panel">
			<Tabs
				size="small"
				className="quick-sql-schema-tabs"
				activeKey={activeTab}
				onChange={handleTabChange}
				tabBarExtraContent={extra}
				items={[
					{
						key: "form",
						label: "表单",
						children: (
							<div className="quick-sql-schema-tab-body">
								<SchemaForm schema={formSchema} readOnly={readOnly} onChange={handleFormChange} />
							</div>
						)
					},
					{
						key: "ddl",
						label: "DDL",
						children: (
							<Input.TextArea
								className="quick-sql-schema-ddl"
								value={ddlText}
								readOnly={readOnly}
								onChange={(e) => setDdlText(e.target.value)}
								spellCheck={false}
							/>
						)
					}
				]}
			/>
		</div>
	);
}
