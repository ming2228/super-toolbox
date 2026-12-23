let records;
export function init(data) { records = data; }
function read(kind, id) {
    const item = records[kind]?.[id];
    if (!item || item.id !== id) throw Error("记录不存在 " + id);
    return item;
}
export const getRequest = id => read("requests", id);
export const getCollection = id => read("collections", id);
export const getFolder = id => read("folders", id);
export const getRequestCase = id => read("cases", id);
export const listEnvVarKeys = () => Object.keys(records.defaults);
function unavailable() { throw Error("变量写入由 Rust 服务管理"); }
export {unavailable as putEnvVar, unavailable as putCollectionVar};
export const readEnvVarDefaults = () => records.defaults;
export const decryptStoredVar = row => row.value;
function readVars(id) {
    return Object.entries(records.vars[id] ?? {}).map(([key,value]) => ({key,value}));
}
export {readVars as readEnvVarRecords, readVars as readCollectionVarRecords};
