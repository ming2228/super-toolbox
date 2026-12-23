export type TimestampUnit = "ms" | "s";

const localTimePatterns = [
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?)?)?$/,
  /^(\d{4})\/(\d{2})(?:\/(\d{2})(?: (\d{2}):(\d{2})(?::(\d{2}))?)?)?$/,
  /^(\d{4})年(?:(\d{2})月(?:(\d{2})日(?: (\d{2}):(\d{2})(?::(\d{2}))?)?)?)?$/,
  /^(\d{4})年-(\d{2})月$/
];
const isoTimePattern = /^([+-]\d{6}|\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function readTimeParts(match: RegExpMatchArray) {
  const [, yearText, monthText = "1", dayText = "1", hourText = "0", minuteText = "0", secondText = "0"] = match;
  const [year, month, day, hour, minute, second] = [yearText, monthText, dayText, hourText, minuteText, secondText].map(Number);
  const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1] || hour > 23 || minute > 59 || second > 59) return null;
  return {year, month, day, hour, minute, second};
}

export function dateFromTimeText(input: string): Date | null {
  const text = input.trim();
  const iso = text.match(isoTimePattern);
  if (iso) {
    if (!readTimeParts(iso)) return null;
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  for (const pattern of localTimePatterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const parts = readTimeParts(match);
    if (!parts) return null;
    const {year, month, day, hour, minute, second} = parts;
    const date = new Date(0);
    date.setHours(0, 0, 0, 0);
    date.setFullYear(year, month - 1, day);
    date.setHours(hour, minute, second, 0);
    // Reject nonexistent local times if a daylight-saving transition normalizes the input.
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day || date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second) return null;
    return date;
  }
  return null;
}

export function dateFromTimestamp(input: unknown, unit?: TimestampUnit): Date | null {
  if (typeof input !== "string" && typeof input !== "number") return null;
  if (typeof input === "string" && !/^[+-]?\d+$/.test(input.trim())) return null;
  const timestamp = Number(input);
  if (!Number.isSafeInteger(timestamp)) return null;
  // Keep the omitted-unit behavior of the original endpoint for existing API callers.
  const resolvedUnit = unit ?? (String(timestamp).length > 10 ? "ms" : "s");
  const date = new Date(resolvedUnit === "ms" ? timestamp : timestamp * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}
