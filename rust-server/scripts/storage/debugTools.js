import {z} from "zod";

const id = z.string().min(1).max(128).describe("debug_list_projects 返回的运行配置 ID");
const thread = z.string().min(1).max(128);
const frame = z.string().min(1).max(128);
const objectId = z.string().min(1).max(128);
const className = z.string().min(1).max(511).describe("Java 全限定类名");
const location = {class: className, line: z.int().positive()};
const after = z.int().nonnegative();

// The bridge sends only parsed inputs and a server-selected action to Rust.
// The tool registry applies the same key scopes as for all other MCP tools.
export function registerDebugTools(tool, tools, scopes) {
    function add(name, action, description, fields = {}, effect = "read") {
        const schema = z.strictObject(action === "list" ? {} : {id, ...fields});
        const read = effect === "read" && action !== "evaluate";
        const scope = scopes.includes("project.full") ? "project.full"
            : read && scopes.includes("project.query") ? "project.query" : "project.debug";
        tool(scope, name, description, schema, () => {
            throw Error("需要本机调试服务");
        }, effect);
        const entry = tools.get(name);
        if (!entry) return;
        if (scope === "project.debug") entry.debugAction = action;
        else entry.projectRequest = data => action === "list"
            ? {scope, action: "list", body: {}}
            : {scope, action: "debug", body: {...data, action}};
    }
    add("debug_list_projects", "list", "列出可访问的 Java 运行配置，先获取配置 ID。");
    add("debug_start", "start", "以调试模式启动所选配置，会在服务端执行项目代码。", {}, "external");
    add("debug_stop", "stop", "停止所选配置的调试进程。", {}, "destructive");
    add("debug_state", "state", "查询调试状态、断点和最近事件。");
    add("debug_pause", "pause", "暂停调试目标。", {}, "write");
    add("debug_resume", "resume", "继续执行调试目标。", {}, "write");
    add("debug_step", "step", "单步进入、跳过或跳出。", {kind: z.enum(["into", "over", "out"])}, "write");
    add("debug_set_breakpoint", "setBreakpoint", "设置暂停断点、日志点或快照点。条件为只读表达式，日志模板示例 ${order.id}。", {
        ...location, kind: z.enum(["pause", "log", "snapshot"]),
        condition: z.string().max(512).optional(), message: z.string().max(1024).optional()
    }, "write");
    add("debug_remove_breakpoint", "clearBreakpoint", "按类名和行号删除断点。", location, "write");
    add("debug_list_breakpoints", "breakpoints", "列出当前断点。");
    add("debug_get_threads", "threads", "获取调试目标线程列表。");
    add("debug_get_stack", "frames", "查询暂停线程的栈帧。", {thread});
    add("debug_get_variables", "variables", "读取暂停栈帧中的变量。", {thread, frame});
    add("debug_expand_object", "expand", "展开暂停期间的对象。", {objectId, offset: after.optional()});
    add("debug_object_json", "json", "将暂停期间的对象展开为有限深度的 JSON。", {objectId});
    add("debug_evaluate", "evaluate", "在暂停栈帧内计算只读表达式，不调用 Java 方法。", {thread, frame, expression: z.string().min(1).max(512)});
    add("debug_snapshot", "snapshot", "保存暂停栈帧的变量快照。", {thread, frame}, "write");
    add("debug_get_snapshots", "snapshots", "读取调试快照。");
    add("debug_wait_event", "wait", "等待指定序号之后的调试事件。首次传 after=0。", {after, timeoutMs: z.int().min(0).max(3000).optional()});
    add("debug_get_logs", "logs", "读取指定序号之后的运行日志。", {after: after.optional()});
    add("debug_list_sources", "sources", "列出运行模块 src/main/java 内的目录及 Java 源文件。path 为相对目录，省略时列出顶层。", {path: z.string().max(1024).optional()});
    add("debug_source", "source", "按行读取项目内指定 Java 类的源码。行号从 1 开始，默认读取 300 行。", {
        class: className, startLine: z.int().positive().max(1048576).optional(), lineCount: z.int().positive().max(1000).optional()
    });
    add("debug_hot_swap", "hotSwap", "用项目 target/classes 中已编译的类热替换目标类。", {class: className}, "external");
}
