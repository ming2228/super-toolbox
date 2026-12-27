import {Decimal, installPrecision, stringifyExact} from "../../shared/precision.ts";
import {cloneScriptBody, createScriptHeaders} from "./core/utils/httpClientScriptRequest.ts";
import {copyVariableTypes, hasJsonVariables, writeVariable} from "../../shared/httpClientLoopValues.ts";

// This module is bundled only in the disposable HTTP QuickJS runtime.
installPrecision();

const AsyncFunction = (async () => {}).constructor;
const {sha1, delay, setBudget} = globalThis.host;
let sequence = 0;
const timers = new Set();
globalThis.structuredClone = value => JSON.parse(JSON.stringify(value));
globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const id = ++sequence;
    timers.add(id);
    delay(Math.max(0, Math.min(30000, Number(ms) || 0))).then(() => {
        if (timers.delete(id)) fn(...args);
    });
    return id;
};
globalThis.clearTimeout = id => timers.delete(id);
function requireModule(name) {
    if (name !== "crypto-js") throw Error("脚本不支持加载模块 " + name);
    return {SHA1: value => {
        const hex = sha1(String(value));
        return {toString: () => hex};
    }};
}
export function pmResponse(res) {
    return {code: res.status, headers: res.headers, text: () => res.body, json: () => JSON.parse(res.body)};
}
export async function runHttpScript(kind, code, ctx, sendRequest) {
    const logs = [], tests = [], pending = [];
    const vars = {...ctx.vars};
    copyVariableTypes(ctx.vars, vars);
    const list = createScriptHeaders(ctx.headers, ctx.headerItems);
    let body = ctx.body && cloneScriptBody(ctx.body, vars);
    const request = {
        url: ctx.url, method: ctx.method, headers: list.facade,
        get body() { return body ??= ctx.resolveBody(vars); },
        set body(value) { body = value; }
    };
    const console = {log: (...args) => logs.push(args.map(value => {
        if (value === null || typeof value !== "object") return String(value);
        try { return stringifyExact(value) ?? String(value); }
        catch { return String(value); }
    }).join(" "))};
    const pm = {
        console, request, sendRequest,
        environment: {
            get: k => vars[k],
            set: (k,v) => {
                const numeric = typeof v === "bigint" || typeof v === "number" || v instanceof Decimal;
                writeVariable(vars, String(k), numeric ? (hasJsonVariables(vars) ? v : stringifyExact(v)) : String(v));
            }
        },
        response: kind === "post" && ctx.response ? pmResponse(ctx.response) : undefined,
        test(name, fn) {
            const test = {name, passed: true};
            tests.push(test);
            const task = (async () => {
                try { await fn(); }
                catch (e) { test.passed = false; test.error = String(e); }
            })();
            pending.push(task);
            return task;
        }
    };
    let timer;
    setBudget(true);
    try {
        await Promise.race([
            (async () => {
                await new AsyncFunction("pm", "console", "require", code)(pm, console, requireModule);
                await Promise.all(pending);
            })(),
            new Promise((_,reject) => {timer = setTimeout(() => reject(Error("timed out")), 3000);})
        ]);
    } catch (e) {
        throw Error("脚本失败: " + e.message);
    } finally {
        clearTimeout(timer);
        setBudget(false);
    }
    const headers = Object.fromEntries(Object.entries(request.headers).map(([k,v]) => [k,String(v)]));
    return {logs, tests, vars, url: String(request.url), headers, body,
        headerItems: request.headers === list.facade ? list.items :
            Object.entries(headers).map(([key,value]) => ({key,value}))};
}
