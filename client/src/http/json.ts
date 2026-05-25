import defaultInstance from "./defaultInstance.ts";

import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/json");

export function formatJson(options: { input: string, space?: number }) {
  return defaultInstance.post<string>(BASE_URL + "/jsonFormat", options);
}

export function base64Encode(input: string) {
  return defaultInstance.post<string>(BASE_URL + "/base64Encode", {input});
}

export function base64Decode(input: string) {
  return defaultInstance.post<string>(BASE_URL + "/base64Decode", {input});
}

export function timestamp(input: string|number) {
  return defaultInstance.post<{
    iso: string;
    local: string;
  }>(BASE_URL + "/timestamp", {input});
}

export default {
  formatJson,
  base64Encode,
  base64Decode,
  timestamp
};