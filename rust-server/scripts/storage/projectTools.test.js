import assert from "node:assert/strict";
import {test} from "node:test";
import {z} from "zod";
import {toolRegistrar} from "../core/mcp/tools.ts";
import {effectiveScopes,registerProjectTools} from "./projectTools.js";

const query = "project.query", full = "project.full", project = "project";
function registry(key, allowed = [query,full]) {
    const tools = new Map();
    const scopes = effectiveScopes(key, allowed);
    const tool = toolRegistrar({
        registerTool(name,info) {
            assert(!tools.has(name));
            tools.set(name,{info});
        }
    },scopes);
    registerProjectTools(tool, tools, scopes);
    return tools;
}

test("project requires both a key selection and a current account grant", () => {
    assert.equal(registry(["logs.read","http.read"]).size,0);
    assert.equal(registry([project],[]).size,0);
    assert.deepEqual(effectiveScopes([project,"logs.read"],undefined),["logs.read"]);
    assert.deepEqual(effectiveScopes([project],[query,full]),[full]);
    assert.deepEqual(effectiveScopes([project],[query]),[query]);
});

test("a query account gets read-only tools", () => {
    const tools = registry([project],[query]);
    for (const name of ["project_details","project_list","project_wait","project_status","project_logs","project_search_logs",
        "debug_get_stack","debug_get_variables","debug_list_sources","debug_get_snapshots"]) {
        assert(tools.has(name),name);
    }
    for (const {info} of tools.values()) assert(info.annotations.readOnlyHint);
    for (const name of ["project_start","project_restart","project_edit_config","project_compile","project_force_stop",
        "project_scan_trusted","project_add_trusted","debug_evaluate","debug_start","debug_snapshot","debug_hot_swap"]) {
        assert(!tools.has(name),name);
    }
    const entry = tools.get("project_logs");
    const body = {id:"cfg", mode:"normal", before:100, limit:1000};
    assert.deepEqual(entry.projectRequest(entry.info.inputSchema.parse(body)),{scope:query,action:"logs",body});
    for(const extra of [{limit:1001},{scope:full},{action:"start"},{logMode:"raw"}]) {
        assert(!entry.info.inputSchema.safeParse({...body,...extra}).success);
    }
});

test("full tools expose strict schemas and route to server-owned actions", () => {
    const tools = registry([project]);
    assert(!tools.has("project_scan_trusted") && !tools.has("project_add_trusted"));
    for (const {info} of tools.values()) {
        assert.equal(z.toJSONSchema(info.inputSchema,{io:"input"}).additionalProperties,false);
    }
    const input = {id:"cfg",mode:"debug"};
    assert.deepEqual(tools.get("project_start").projectRequest(input),{scope:full,action:"startDebug",body:input});
    assert.deepEqual(tools.get("debug_start").projectRequest({id:"cfg"}),{scope:full,action:"debug",body:{id:"cfg",action:"start"}});
    for(const [name,action] of Object.entries({build:"package",
        build_with_tests:"packageTest",copy_config:"saveConfig",force_stop:"forceStop",delete_config:"remove"})) {
        const item = tools.get("project_"+name);
        assert(!item.info.annotations.readOnlyHint);
        assert.equal(item.projectRequest({}).action,action);
    }
});

test("only full accounts with project access manage JDK and Maven, with fixed operations and no server administration", () => {
    const prefix = "project_environment_";
    const names = tools => [...tools.keys()].filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length));
    for (const limited of [registry([project],[query]), registry([]), registry([project],[])]) {
        assert.deepEqual(names(limited), []);
    }
    const tools = registry([project]);
    assert.deepEqual(names(tools).sort(), [
        "add","bind","cancel","check","delete","download","forget_root","list","remove","scan","toggle_default","versions"
    ]);
    const expected = {jdk:"",maven:""};
    const binding = {id:"config", revision:"current", expected, bindings:{jdk:"tool",maven:""}};
    const entry = tools.get(prefix+"bind");
    assert.deepEqual(entry.projectRequest(entry.info.inputSchema.parse(binding)), {
        scope:full,action:"environment",body:{...binding,scope:"profile",action:"bind"}
    });
    for (const [name,body] of [
        ["list",{action:"saveStorage"}], ["scan",{action:"saveDirectory"}],
        ["bind",{...binding,scope:"project"}], ["bind",{...binding,expected:undefined}],
        ["add",{kind:"git",path:"/tmp"}], ["delete",{id:"missingDirectory"}],
        ["download",{kind:"jdk",version:"17"}],
    ]) assert.equal(tools.get(prefix+name).info.inputSchema.safeParse(body).success,false,name);
    assert.equal(tools.get(prefix+"delete").info.annotations.destructiveHint,true);
});
