import type {DatabaseEditColumn} from "./databaseManager.js";

const integerLimits: Record<string, readonly [string, string, string]> = {
	tinyint: ["127", "128", "255"],
	smallint: ["32767", "32768", "65535"],
	mediumint: ["8388607", "8388608", "16777215"],
	int: ["2147483647", "2147483648", "4294967295"],
	bigint: ["9223372036854775807", "9223372036854775808", "18446744073709551615"],
};

const decimal = /^[+-]?\d+(?:\.\d+)?$/;
const exceeds = (digits: string, limit: string) =>
	digits.length > limit.length || (digits.length === limit.length && digits > limit);

function validDate(year: number, month: number, day: number): boolean {
	const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
	const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return year >= 1000 && day >= 1 && day <= (days[month - 1] ?? 0);
}

function normalizeTemporal(value: string, dataType: string, type: string): string | undefined {
	if (dataType === "year") {
		return /^\d{4}$/.test(value) && (value === "0000" || (Number(value) >= 1901 && Number(value) <= 2155)) ? value : undefined;
	}
	const precision = Number(/\((\d+)\)/.exec(type)?.[1] ?? 0);
	if (dataType === "time") {
		const parts = /^-?(\d{2,3}):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?$/.exec(value);
		return parts && Number(parts[1]) <= 838 && (parts[4]?.length ?? 0) <= precision ? value : undefined;
	}
	if (dataType === "date" && !/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
	const parts = /^(\d{4})-(\d{2})-(\d{2})(?:[ T]([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,6}))?)?$/.exec(value);
	if (!parts || !validDate(Number(parts[1]), Number(parts[2]), Number(parts[3]))) return;
	if (dataType !== "date" && (!parts[4] || (parts[7]?.length ?? 0) > precision)) return;
	return value.replace("T", " ");
}

// Undefined means invalid. Null is an explicit SQL NULL supplied by the context menu.
export function normalizeDatabaseCellValue(column: DatabaseEditColumn, value: string | null): string | null | undefined {
	if (value === null) return column.nullable ? null : undefined;
	const {dataType, type} = column;
	if (dataType === "json") {
		try {
			const parsed: unknown = JSON.parse(value);
			return parsed !== null && typeof parsed === "object" ? value : undefined;
		} catch {
			return;
		}
	}
	const input = value.trim();
	if (["date", "datetime", "timestamp", "time", "year"].includes(dataType)) return normalizeTemporal(input, dataType, type);

	const limits = integerLimits[dataType];
	const fixed = dataType === "decimal" || dataType === "numeric";
	const floating = dataType === "float" || dataType === "double" || dataType === "real";
	if (!limits && !fixed && !floating) return value;
	const pattern = floating ? /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i : decimal;
	if (!pattern.test(input)) return;
	const negative = input.startsWith("-");
	const unsigned = /\b(?:unsigned|zerofill)\b/i.test(type);
	if (negative && unsigned) return;
	if (floating) {
		const number = Number(input);
		if (!Number.isFinite(number) || (dataType === "float" && !Number.isFinite(Math.fround(number)))) return;
		return input.replace(/^\+/, "");
	}

	const [whole = "", fraction = ""] = input.replace(/^[+-]/, "").split(".");
	const digits = whole.replace(/^0+(?=\d)/, "");
	if (limits) {
		const limit = unsigned ? limits[2] : negative ? limits[1] : limits[0];
		if (exceeds(digits, limit)) return;
		return negative && digits !== "0" ? "-" + digits : digits;
	}
	const precision = /\((\d+),(\d+)\)/.exec(type);
	if (precision) {
		const scale = Number(precision[2]);
		const beforePoint = digits === "0" ? 0 : digits.length;
		if (beforePoint > Number(precision[1]) - scale || fraction.length > scale) return;
	}
	return input.replace(/^\+/, "");
}
