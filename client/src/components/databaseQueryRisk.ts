import type {DatabaseQueryPreflight, DatabaseQueryRisk} from "../http/databaseManager.ts";

function validRisk({statement, sql, action, reason, table, count, level, confirmation, preview}: DatabaseQueryRisk, total: number) {
	if (!Number.isInteger(statement) || statement < 1 || statement > total) return false;
	if (![sql, action, reason].every(text => typeof text === "string" && text.trim())) return false;
	if (table != null && typeof table !== "string") return false;
	if (count != null && (!Number.isInteger(count) || count < 0)) return false;
	if (preview && (!Array.isArray(preview.columns) || !preview.columns.every(col => typeof col === "string")
		|| !Array.isArray(preview.rows) || !preview.rows.every(row => Array.isArray(row) &&
			row.every(cell => cell === null || typeof cell === "string")))) return false;
	if (level === "high") return typeof confirmation === "string" && !!confirmation.trim();
	return level === "medium" || (level === "low" && count != null && count <= 10);
}

export function reviewQuery({ticket, risks, statementCount}: DatabaseQueryPreflight) {
	if (typeof ticket !== "string" || !Array.isArray(risks) || !Number.isInteger(statementCount) || statementCount < 0
		|| (risks.length && !ticket) || !risks.every(risk => validRisk(risk, statementCount))) {
		throw new Error("SQL 风险检查结果无效");
	}
	const empty = risks.filter(risk => risk.level === "low" && risk.count === 0).map(risk => risk.statement);
	return {
		empty,
		skip: statementCount === 1 && empty.length > 0 && risks.length === 1,
		prompt: risks.some(risk => risk.level !== "low")
	};
}

export function matchedConfirmations(risks: DatabaseQueryRisk[], inputs: string[]) {
	const answers: string[] = [];
	for (const [index, risk] of risks.entries()) {
		if (risk.level !== "high") continue;
		if (!risk.confirmation || inputs[index] !== risk.confirmation) return;
		answers.push(inputs[index]);
	}
	return answers;
}
