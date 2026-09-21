import {Button, Descriptions, Drawer, Table, Typography} from "antd";
import type {HttpLoadtestReport, LoadtestSeriesPoint} from "../../http/httpClient.ts";
import {
	asReportSummary,
	downloadLoadtestReportJson,
	fmtMs,
	fmtNum,
	fmtPct,
	parseErrorSamples,
	REPORT_STATUS_LABEL,
	stepNameById
} from "./loadtestReportView.ts";
import {
	polylinePoints,
	seriesHasNumeric,
	seriesToErrorRate,
	seriesToP95,
	seriesToQps,
	seriesToVus
} from "./LoadtestChart.tsx";

const {Title} = Typography;
const EMPTY = "—";
const ERROR_KINDS = ["connect", "timeout", "http_4xx", "http_5xx", "assertion"] as const;

type ConfigSnapshot = {
	vuTarget?: number | null;
	rampSeconds?: number | null;
	durationSeconds?: number | null;
	maxRequests?: number | null;
	steps?: Array<{id?: string; name?: string}>;
};

function valueOrDash(value: unknown): string {
	return value == null || value === "" ? EMPTY : String(value);
}

function secondsOrDash(value: unknown): string {
	return typeof value === "number" && !Number.isNaN(value) ? `${fmtNum(value)}s` : EMPTY;
}

function ReportChart({label, values}: {label: string; values: number[]}) {
	return (
		<div style={{marginBottom: 12}}>
			<div>{label}</div>
			<svg width={640} height={120} viewBox="0 0 640 120" role="img" aria-label={label}>
				<polyline
					fill="none"
					stroke="currentColor"
					strokeWidth={2}
					points={polylinePoints(values, 640, 120)}
				/>
			</svg>
		</div>
	);
}

export function LoadtestReportDrawer({
	open,
	report,
	onClose
}: {
	open: boolean;
	report: HttpLoadtestReport | null;
	onClose: () => void;
}) {
	const summary = report ? asReportSummary(report.summary) : null;
	const config = (report?.configSnapshot && typeof report.configSnapshot === "object"
		? report.configSnapshot
		: {}) as ConfigSnapshot;
	const names = stepNameById(report?.configSnapshot);
	const configuredStepIds = Array.isArray(config.steps)
		? config.steps.flatMap((step) => (typeof step.id === "string" ? [step.id] : []))
		: [];
	const stepIds = configuredStepIds.length ? configuredStepIds : Object.keys(summary?.steps ?? {});
	const statusRows = Object.entries(summary?.statusCounts ?? {}).map(([status, count]) => ({
		status,
		count
	}));
	const stepRows = stepIds.map((id) => ({id, name: names[id] ?? id, metrics: summary?.steps?.[id]}));
	const samples = report ? parseErrorSamples(report.samples) : [];
	const series = Array.isArray(report?.series) ? (report.series as LoadtestSeriesPoint[]) : null;

	return (
		<Drawer
			open={open}
			onClose={onClose}
			width={1320}
			title="报告详情"
			destroyOnHidden
			extra={
				report ? (
					<Button type="primary" onClick={() => downloadLoadtestReportJson(report)}>
						导出
					</Button>
				) : null
			}
		>
			{report ? (
				<>
					<Title level={5}>配置</Title>
					<Descriptions column={2} size="small">
						<Descriptions.Item label="环境">{valueOrDash(report.environmentName)}</Descriptions.Item>
						<Descriptions.Item label="VU">{valueOrDash(config.vuTarget)}</Descriptions.Item>
						<Descriptions.Item label="爬升">{secondsOrDash(config.rampSeconds)}</Descriptions.Item>
						<Descriptions.Item label="时长">{secondsOrDash(config.durationSeconds)}</Descriptions.Item>
						<Descriptions.Item label="最大请求">{valueOrDash(config.maxRequests)}</Descriptions.Item>
						<Descriptions.Item label="实际耗时">
							{secondsOrDash(
								typeof summary?.elapsedMs === "number" ? summary.elapsedMs / 1000 : undefined
							)}
						</Descriptions.Item>
						<Descriptions.Item label="状态">
							{REPORT_STATUS_LABEL[report.status] ?? report.status ?? EMPTY}
						</Descriptions.Item>
					</Descriptions>

					<Title level={5}>流量</Title>
					<Descriptions column={2} size="small">
						<Descriptions.Item label="完成">{valueOrDash(summary?.completed)}</Descriptions.Item>
						<Descriptions.Item label="失败">{valueOrDash(summary?.failed)}</Descriptions.Item>
						<Descriptions.Item label="前置错误">{valueOrDash(summary?.preErrorCount)}</Descriptions.Item>
						<Descriptions.Item label="累计 QPS">{fmtNum(summary?.cumulativeQps)}</Descriptions.Item>
						<Descriptions.Item label="错误率">{fmtPct(summary?.errorRate)}</Descriptions.Item>
					</Descriptions>

					<Title level={5}>延迟</Title>
					<Descriptions column={2} size="small">
						<Descriptions.Item label="min">{fmtMs(summary?.min)}</Descriptions.Item>
						<Descriptions.Item label="avg">{fmtMs(summary?.avg)}</Descriptions.Item>
						<Descriptions.Item label="p50">{fmtMs(summary?.p50)}</Descriptions.Item>
						<Descriptions.Item label="p95">{fmtMs(summary?.p95)}</Descriptions.Item>
						<Descriptions.Item label="p99">{fmtMs(summary?.p99)}</Descriptions.Item>
						<Descriptions.Item label="max">{fmtMs(summary?.max)}</Descriptions.Item>
					</Descriptions>

					<Title level={5}>错误分类</Title>
					<Descriptions column={2} size="small">
						{ERROR_KINDS.map((kind) => (
							<Descriptions.Item key={kind} label={kind}>
								{summary?.errorKinds ? String(summary.errorKinds[kind] ?? 0) : EMPTY}
							</Descriptions.Item>
						))}
					</Descriptions>

					<Title level={5}>状态码</Title>
					<Table
						size="small"
						rowKey="status"
						pagination={false}
						dataSource={statusRows}
						locale={{emptyText: "无状态码"}}
						columns={[
							{title: "状态", dataIndex: "status"},
							{title: "数量", dataIndex: "count"}
						]}
					/>

					<Title level={5}>步骤</Title>
					<Table
						size="small"
						rowKey="id"
						pagination={false}
						dataSource={stepRows}
						columns={[
							{title: "步骤", dataIndex: "name"},
							{title: "完成", render: (_value, row) => valueOrDash(row.metrics?.completed)},
							{title: "失败", render: (_value, row) => valueOrDash(row.metrics?.failed)},
							{title: "末秒QPS", render: (_value, row) => fmtNum(row.metrics?.instantQps)},
							{title: "min", render: (_value, row) => fmtMs(row.metrics?.min)},
							{title: "avg", render: (_value, row) => fmtMs(row.metrics?.avg)},
							{title: "p50", render: (_value, row) => fmtMs(row.metrics?.p50)},
							{title: "p95", render: (_value, row) => fmtMs(row.metrics?.p95)},
							{title: "p99", render: (_value, row) => fmtMs(row.metrics?.p99)},
							{title: "max", render: (_value, row) => fmtMs(row.metrics?.max)},
							{title: "错误率", render: (_value, row) => fmtPct(row.metrics?.errorRate)},
							{
								title: "错误分类",
								render: (_value, row) =>
									row.metrics?.errorKinds
										? ERROR_KINDS.map((kind) => `${kind}: ${row.metrics!.errorKinds![kind] ?? 0}`).join(", ")
										: EMPTY
							},
							{
								title: "状态码",
								render: (_value, row) => {
									const entries = Object.entries(row.metrics?.statusCounts ?? {});
									return entries.length
										? entries.map(([status, count]) => `${status}: ${count}`).join(", ")
										: EMPTY;
								}
							}
						]}
					/>

					<Title level={5}>曲线</Title>
					{series?.length ? (
						<>
							<ReportChart label="QPS" values={seriesToQps(series)} />
							{seriesHasNumeric(series, "p95") ? (
								<ReportChart label="p95" values={seriesToP95(series)} />
							) : null}
							{seriesHasNumeric(series, "errorRate") ? (
								<ReportChart label="错误率" values={seriesToErrorRate(series)} />
							) : null}
							<ReportChart label="VU" values={seriesToVus(series)} />
						</>
					) : (
						<div>无曲线</div>
					)}

					<Title level={5}>样本</Title>
					<Table
						size="small"
						rowKey={(_row, index) => String(index)}
						pagination={false}
						dataSource={samples}
						locale={{emptyText: "无样本"}}
						columns={[
							{title: "步骤", render: (_value, row) => names[row.stepId] ?? row.stepId},
							{title: "错误类", dataIndex: "kind"},
							{title: "状态", render: (_value, row) => row.status ?? EMPTY},
							{title: "耗时", render: (_value, row) => fmtMs(row.durationMs)},
							{title: "内容", dataIndex: "message"}
						]}
					/>
				</>
			) : null}
		</Drawer>
	);
}

export default LoadtestReportDrawer;
