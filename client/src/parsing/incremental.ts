import type {DatabaseSqlDiagnostic as Issue} from "../../../shared/databaseManager.ts";
import {MysqlQueryBatch} from "../../../rust-server/scripts/core/utils/mysqlQueryBatch.ts";

type Check = (sql: string) => Promise<Issue[]>;

// Re-scan statement boundaries on every edit. Reuse relative diagnostics only
// when the entire trimmed statement matches. Mode changes invalidate the batch.
export function incremental(check: Check) {
	const cache = new Map<string, Issue[]>();
	let chars = 0;
	return async (sql: string): Promise<Issue[]> => {
		if (!sql.includes(";") || /\\|\bdelimiter\b|\/\*!/i.test(sql)) return check(sql);
		const batch = new MysqlQueryBatch(sql, {limitResults: false});
		const issues: Issue[] = [];
		try {
			for (let item = batch.next(); item; item = batch.next()) {
				const text = item.sql;
				let local = cache.get(text);
				if (!local) {
					local = await check(text);
					if (text.length <= 64_000) {
						while (cache.size >= 256 || chars + text.length > 300_000) {
							const first = cache.keys().next().value!;
							chars -= first.length;
							cache.delete(first);
						}
						cache.set(text, local);
						chars += text.length;
					}
				}
				for (const {from, to, message} of local) {
					issues.push({from: item.start + from, to: item.start + to, message});
					if (issues.length === 20) return issues;
				}
			}
			return issues;
		} catch {
			return check(sql);
		}
	};
}
