import defaultInstance from "./defaultInstance.ts";

import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/json");

export function base64Encode(input: string) {
  return defaultInstance.post<string>(BASE_URL + "/base64Encode", {input});
}

export function base64Decode(input: string) {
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
  return defaultInstance.post<string>(BASE_URL + "/timeToTimestamp", {input, unit});
}

export function snowflake() {
  return defaultInstance.post<string>(BASE_URL + "/snowflake", {});
}

export function uuid() {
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
