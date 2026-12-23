import defaultInstance from "./defaultInstance.ts";
import {apiUrl} from "./apiBase.ts";

const BASE_URL = apiUrl("/vault");

function getRedisKeyFilterPreference() {
	return defaultInstance.get<{locked: boolean; value: string}>(BASE_URL + "/redis-key-filter");
}

function setRedisKeyFilterPreference(body: {locked: boolean; value: string}) {
	return defaultInstance.put<null>(BASE_URL + "/redis-key-filter", body);
}

function getRedisSelectedDbPreferences() {
	return defaultInstance.get<Record<string, number>>(BASE_URL + "/redis-selected-dbs");
}

function setRedisSelectedDbPreferences(body: Record<string, number>) {
	return defaultInstance.put<null>(BASE_URL + "/redis-selected-dbs", body);
}

export default {
	getRedisKeyFilterPreference,
	setRedisKeyFilterPreference,
	getRedisSelectedDbPreferences,
	setRedisSelectedDbPreferences
};
