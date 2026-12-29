import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";
import {browserParsing, queue} from "../parsing/dispatch.ts";
import {randomId} from "../utils/randomId.ts";
import {convertText, explicitTimestamp} from "../parsing/stringTools.ts";

const worker = queue(() => new Worker(new URL("../parsing/stringTools.worker.ts", import.meta.url), {type:"module"}), 15000);

function result(value: string | null, message = ""): AppClient.Result<string> {
  return {code: value == null ? 400 : 200, success: value != null, result: value ?? "", message};
}

async function convert(input: string, decode: boolean) {
  try {
    const payload = {input, decode};
    const output = input.length >= 65536 ? await worker<string | null>(payload) : convertText(payload);
    return result(output, output === null ? "Invalid Base64" : "");
  } catch (e) {
    return result(null, e instanceof DOMException ? "Invalid Base64" : String(e instanceof Error ? e.message : e));
  }
}

const BASE_URL = apiUrl("/json");

export function base64Encode(input: string) {
  if (browserParsing()) return convert(input, false);
  return defaultInstance.post<string>(BASE_URL + "/base64Encode", {input});
}

export function base64Decode(input: string) {
  if (browserParsing()) return convert(input, true);
  return defaultInstance.post<string>(BASE_URL + "/base64Decode", {input});
}

export type TimestampUnit = "ms" | "s";

export function timestamp(input: string | number, unit?: TimestampUnit) {
  return defaultInstance.post<{
    iso: string;
    local: string;
  }>(BASE_URL + "/timestamp", {input, unit});
}

export function timeToTimestamp(input: string, unit: TimestampUnit) {
  // Only timestamps with an explicit offset are independent of the selected server's time zone.
  if (browserParsing()) {
    const value = explicitTimestamp(input, unit);
    if (value !== undefined) return Promise.resolve(result(value, value === null ? "时间格式无效或日期不存在" : ""));
  }
  return defaultInstance.post<string>(BASE_URL + "/timeToTimestamp", {input, unit});
}

export function snowflake() {
  return defaultInstance.post<string>(BASE_URL + "/snowflake", {});
}

export function uuid() {
  if (browserParsing()) return Promise.resolve(result(randomId()));
  return defaultInstance.post<string>(BASE_URL + "/uuid", {});
}

export default {
  base64Encode,
  base64Decode,
  timestamp,
  timeToTimestamp,
  snowflake,
  uuid
};
