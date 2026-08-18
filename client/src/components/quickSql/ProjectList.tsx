import {Button, Empty, List, Popconfirm, Space, Tag, Typography} from "antd";
import {DeleteOutlined, EditOutlined, PlusOutlined} from "@ant-design/icons";
import type {SqlDialect, SqlProjectPublic, SqlProjectSource} from "../../http/quickSql.ts";

const {Text} = Typography;

const dialectLabels: Record<SqlDialect, string> = {
	mysql: "MySQL",
	sqlite: "SQLite",
	pgsql: "PostgreSQL"
};

const sourceLabels: Record<SqlProjectSource, string> = {
	connection: "连库",
	custom: "自定义"
};

export type ProjectListProps = {
	projects: SqlProjectPublic[];
	activeId: string;
	loading?: boolean;
	onSelect: (id: string) => void;
	onCreate: () => void;
	onDelete: (id: string) => void;
	onEditConnection: (project: SqlProjectPublic) => void;
	deletingId?: string;
};

export default function ProjectList({
	projects,
	activeId,
	loading,
	onSelect,
	onCreate,
	onDelete,
	onEditConnection,
	deletingId
}: ProjectListProps) {
	return (
		<div className="quick-sql-project-list">
			<Button type="dashed" block icon={<PlusOutlined />} onClick={onCreate} style={{marginBottom: 8}}>
				新建项目
			</Button>
			<div className="quick-sql-project-list-scroll">
				{projects.length === 0 && !loading ? (
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无项目" />
				) : (
				<List
					size="small"
					split={false}
					loading={loading}
					dataSource={projects}
					locale={{emptyText: "暂无项目"}}
					renderItem={(item) => (
						<List.Item
							className="quick-sql-project-item"
							style={{
								cursor: "pointer",
								background: item.id === activeId ? "rgba(22,119,255,0.15)" : undefined,
								borderRadius: 6,
								padding: "8px"
							}}
							onClick={() => onSelect(item.id)}
						>
							<div className="quick-sql-project-item-body">
								<div className="quick-sql-project-item-head">
									<Text strong ellipsis className="quick-sql-project-item-name">
										{item.name}
									</Text>
								<Space size={0} onClick={(e) => e.stopPropagation()}>
									{item.source === "connection" && (
										<Button
											type="text"
											size="small"
											icon={<EditOutlined />}
											title="编辑连接"
											onClick={() => onEditConnection(item)}
										/>
									)}
									<Popconfirm
											title={`删除项目「${item.name}」？`}
											description="此操作不可恢复"
											okText="删除"
											cancelText="取消"
											okButtonProps={{danger: true}}
											onConfirm={() => onDelete(item.id)}
										>
											<Button
												type="text"
												size="small"
												danger
												icon={<DeleteOutlined />}
												loading={deletingId === item.id}
											/>
										</Popconfirm>
									</Space>
								</div>
								<Space size={4}>
									<Tag>{dialectLabels[item.dialect]}</Tag>
									<Tag color={item.source === "connection" ? "blue" : "default"}>
										{sourceLabels[item.source]}
									</Tag>
								</Space>
							</div>
						</List.Item>
					)}
				/>
				)}
			</div>
		</div>
	);
}
