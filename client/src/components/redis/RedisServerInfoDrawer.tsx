import {Alert, Button, Descriptions, Drawer, Spin, Table} from "antd";
import {formatMemoryBytes} from "../../utils/redisMetaFormat.ts";
import {hitRateText} from "../../utils/redisOverview.ts";

const EMPTY = "—";

function dash(value: string | number | null | undefined): string {
	if (value == null || value === "") return EMPTY;
	return String(value);
}

/** `uptimeSec` → `Xd Xh` when ≥ 1 day, otherwise seconds (`Ns`). */
function formatUptimeSec(sec: number | null): string {
	if (sec == null || !Number.isFinite(sec)) return EMPTY;
	const s = Math.max(0, Math.floor(sec));
	if (s < 86400) return `${s}s`;
	const d = Math.floor(s / 86400);
	const h = Math.floor((s % 86400) / 3600);
	return `${d}d ${h}h`;
}

function formatUsedMemory(bytes: number | null): string {
	if (bytes == null || !Number.isFinite(bytes)) return EMPTY;
	return formatMemoryBytes(bytes);
}

function formatMaxMemory(bytes: number | null): string {
	if (bytes == null) return EMPTY;
	if (bytes === 0) return "无上限";
	return formatMemoryBytes(bytes);
}

interface Props {
	open: boolean;
	onClose: () => void;
	overview: RedisTool.Overview | null;
	loading: boolean;
	onRefresh: () => void;
	connectionName?: string;
}

export default function RedisServerInfoDrawer({
	open,
	onClose,
	overview,
	loading,
	onRefresh,
	connectionName
}: Props) {
	return (
		<Drawer
			title={connectionName ? `服务信息 · ${connectionName}` : "服务信息"}
			open={open}
			onClose={onClose}
			width={420}
			className="redis-server-info-drawer"
			extra={
				<Button onClick={onRefresh} loading={loading}>
					刷新
				</Button>
			}
		>
			<Spin spinning={loading}>
				{overview?.keyspaceAvailable === false && <Alert type="warning" showIcon
					message="Redis 未提供 Key 数量统计，可继续浏览可用的 DB。" />}
				<Descriptions column={1} size="small" bordered className="redis-server-info-dl">
					<Descriptions.Item label="版本">{dash(overview?.version)}</Descriptions.Item>
					<Descriptions.Item label="角色">{dash(overview?.role)}</Descriptions.Item>
					<Descriptions.Item label="运行时间">{formatUptimeSec(overview?.uptimeSec ?? null)}</Descriptions.Item>
					<Descriptions.Item label="端口">{dash(overview?.tcpPort)}</Descriptions.Item>
					<Descriptions.Item label="内存已用">{formatUsedMemory(overview?.usedMemory ?? null)}</Descriptions.Item>
					<Descriptions.Item label="峰值">{formatUsedMemory(overview?.usedMemoryPeak ?? null)}</Descriptions.Item>
					<Descriptions.Item label="上限">
						{overview != null ? formatMaxMemory(overview.maxMemory ?? null) : EMPTY}
					</Descriptions.Item>
					<Descriptions.Item label="碎片率">{dash(overview?.fragmentationRatio)}</Descriptions.Item>
					<Descriptions.Item label="客户端">{dash(overview?.connectedClients)}</Descriptions.Item>
					<Descriptions.Item label="每秒命令">{dash(overview?.opsPerSec)}</Descriptions.Item>
					<Descriptions.Item label="命中率">
						{hitRateText(overview?.keyspaceHits ?? null, overview?.keyspaceMisses ?? null)}
					</Descriptions.Item>
				</Descriptions>
				<Table
					size="small"
					rowKey="db"
					pagination={false}
					dataSource={overview?.keyspace ?? []}
					columns={[
						{title: "db", dataIndex: "db"},
						{title: "keys", dataIndex: "keys"},
						{title: "expires", dataIndex: "expires"}
					]}
				/>
			</Spin>
		</Drawer>
	);
}
