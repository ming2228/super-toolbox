import {Flex, Input, Tag, type App} from "antd";
import type {DatabaseQueryPreflight, DatabaseQueryRisk} from "../http/databaseManager.ts";
import {matchedConfirmations} from "./databaseQueryRisk.ts";

const labels = {low: "低风险", medium: "中风险", high: "高风险"};
const colors = {low: "default", medium: "warning", high: "error"};

function Preview({columns, rows}: NonNullable<DatabaseQueryRisk["preview"]>) {
	return <details>
		<summary style={{cursor: "pointer"}}>查看匹配数据（{rows.length} 行，长字段可能截断）</summary>
		<div style={{overflowX: "auto"}}>
			<table style={{textAlign: "left", borderSpacing: "12px 4px", whiteSpace: "pre"}}>
				<thead><tr>{columns.map((column, i) => <th key={i}>{column}</th>)}</tr></thead>
				<tbody>{rows.map((row, i) => <tr key={i}>
					{row.map((cell, j) => <td key={j}>{cell ?? <i>NULL</i>}</td>)}
				</tr>)}</tbody>
			</table>
		</div>
	</details>;
}

export async function confirmQueryRisk(modal: ReturnType<typeof App.useApp>["modal"], {risks, statementCount}: DatabaseQueryPreflight,
	connection: string, database: string | undefined, signal: AbortSignal) {
	const inputs: string[] = [];
	const high = risks.some(risk => risk.level === "high");
	const prompt = modal.confirm({
		title: high ? "确认执行高风险 SQL" : "确认执行中风险 SQL",
		width: 680, focusable: {autoFocusButton: "cancel"}, cancelText: "取消",
		okText: statementCount > 1 ? `执行全部 ${statementCount} 条语句` : "继续执行",
		okButtonProps: {danger: true, disabled: high},
		content: <Flex vertical gap={12} style={{overflowWrap: "anywhere"}}>
			<div>数据源 <strong>{connection}</strong>{database && <> · 当前数据库 <strong>{database}</strong></>}</div>
			<Flex vertical gap={16} style={{maxHeight: "48vh", overflow: "auto"}}>
				{risks.map((risk, index) => <Flex vertical gap={6} key={index}>
					<div><Tag color={colors[risk.level]}>{labels[risk.level]}</Tag>
						<strong>第 {risk.statement} 条 · {risk.action} {risk.table}</strong>
						{risk.count != null && <> · 预计匹配 <strong>{risk.count}</strong> 行</>}
					</div>
					<div>{risk.reason}</div>
					<pre style={{margin: 0, padding: 10, borderRadius: 6, background: "rgba(128,128,128,.12)",
						whiteSpace: "pre-wrap"}}>{risk.sql}</pre>
					{risk.preview?.rows.length ? <Preview {...risk.preview} /> : null}
					{risk.level === "high" && <label>请输入 <code>{risk.confirmation}</code> 确认第 {risk.statement} 条语句
						<Input autoComplete="off" spellCheck={false} onChange={event => {
							inputs[index] = event.target.value;
							prompt.update({okButtonProps: {danger: true, disabled: !matchedConfirmations(risks, inputs)}});
						}} />
					</label>}
				</Flex>)}
			</Flex>
			<div>请核对目标库、表和影响范围。实际影响行数可能随数据变化。</div>
		</Flex>
	});
	signal.addEventListener("abort", prompt.destroy, {once: true});
	const confirmed = await prompt;
	signal.removeEventListener("abort", prompt.destroy);
	if (confirmed && !signal.aborted) return matchedConfirmations(risks, inputs);
}
