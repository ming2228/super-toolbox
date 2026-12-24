import {z} from "zod";
import {registerDebugTools} from "./debugTools.js";

const full = "project.full";
const query = "project.query";

// A key opts into project tools. Only the account chooses the execution level.
export function effectiveScopes(saved, allowed) {
    const scopes = saved.filter(scope => scope !== "project" && scope !== full && scope !== query &&
        (allowed ? allowed.includes(scope) : scope !== "git" && !scope.startsWith("project.")));
    if (saved.includes("project")) {
        if (allowed?.includes(full)) scopes.push(full);
        else if (allowed?.includes(query)) scopes.push(query);
    }
    return scopes;
}

const id = z.string().min(1).max(128).describe("project_list 返回的配置 ID");
const root = z.string().min(1).max(4096).describe("project_list 返回的已授权项目绝对路径");
const revision = z.string().min(1).max(128).describe("源配置当前 revision");
const port = z.int().min(1).max(65535);
const mode = z.enum(["normal", "debug"]);
const seq = z.int().nonnegative();
const env = z.record(z.string(), z.string().nullable()).describe("完整变量表。编辑或复制时用 null 保留已有值，省略变量名会删除它。");
const draft = z.strictObject({
    name: z.string().min(1), module: z.string().min(1), mainClass: z.string().min(1),
    jdk: z.string(), settings: z.string(), profile: z.string(), workDir: z.string(), springProfile: z.string(),
    buildEnv: env, runEnv: env,
    shortenCommandLine: z.enum(["auto","none","manifest","argfile"]).optional(),
    vmOptions: z.array(z.string()).optional(), args: z.array(z.string()).optional()
});
const fields = {
    root, config: draft, port: port.optional(), debugPort: port.nullable().optional(),
    debugSpringProfile: z.string().optional()
};
const logs = {
    id, mode, after: seq.optional(), before: seq.optional(), until: seq.optional(),
    limit: z.int().min(1).max(1000).optional()
};

export function registerProjectTools(tool, tools, scopes) {
    if (!scopes.includes(full) && !scopes.includes(query)) return;
    registerDebugTools(tool, tools, scopes);
    const read = scopes.includes(full) ? full : query;
    function add(name, action, description, shape, effect = "read", environmentAction) {
        const scope = effect === "read" && !environmentAction ? read : full;
        if (!scopes.includes(scope)) return;
        tool(scope, name, description, z.strictObject(shape), () => {
            throw Error("项目运行需要 Rust 服务端");
        }, effect);
        const entry = tools.get(name);
        if (entry) entry.projectRequest = body => {
            if (environmentAction) {
                const fixed = environmentAction === "bind" ? {scope:"profile"} : {};
                return {scope, action:"environment", body:{...body, ...fixed, action:environmentAction}};
            }
            return {scope, action: action === "start" && body.mode === "debug" ? "startDebug" : action, body};
        };
    }
    add("project_list", "list", "列出账号已授权项目、启动配置、版本和实例状态。若有 nextOffset，用其作为 offset 读取下一页。", {offset:seq.optional()});
    add("project_status", "status", "查询普通和 Debug 实例的运行状态、PID、端口及构建产物。", {id});
    add("project_details", "details", "查看启动配置详情和已脱敏的变量及参数。修改前先读取当前版本。", {id});
    add("project_discover", "discover", "识别 Maven 模块、启动类、Profile 与编译变量。", {
        root, module: z.string().optional(), profile: z.string().optional()
    });
    add("project_preview_idea", "preview", "预览可导入的 IDEA 启动配置。", {root});
    add("project_wait", "wait", "等待启动就绪、停止或任务结束。超时后可继续等待。", {
        id, mode, until: z.enum(["ready","stopped","finished"]), timeoutMs: z.int().min(1).max(30000).optional()
    });
    add("project_logs", "logs", "读取运行日志。默认读末尾 100 行，after/before 排除指定行，until 包含指定行。", logs);
    add("project_search_logs", "logs", "搜索当前启动的脱敏日志，支持跨分片并按原始行号翻页。", {
        ...logs, query: z.string().trim().min(1).max(4096)
    });

    add("project_create_config", "saveConfig", "创建启动方案。提供完整配置，不要在 JVM 或程序参数中写入密钥。", fields, "write");
    add("project_edit_config", "saveConfig", "替换现有配置。提供完整配置，省略 vmOptions 或 args 保留对应参数，运行中实例重启后生效。", {...fields,id,revision}, "destructive");
    add("project_copy_config", "saveConfig", "复制同项目的启动配置，提供完整配置和新名称。省略 vmOptions 或 args 保留源参数。", {...fields,copyFrom:id,revision}, "write");
    add("project_delete_config", "remove", "删除已停止的启动配置及对应本机变量。", {id}, "destructive");
    add("project_import_idea", "import", "导入 IDEA 配置。覆盖同名配置须传 overwrite=true 和当前 revision。", {
        root, name: z.string().min(1), port: port.optional(), overwrite: z.boolean().optional(), revision: revision.optional()
    }, "destructive");
    add("project_compile", "compile", "执行 Maven 编译。", {id}, "external");
    add("project_clean", "clean", "执行 Maven clean 清除编译缓存。", {id}, "destructive");
    add("project_recompile", "recompile", "清理缓存后重新编译。", {id}, "external");
    add("project_build", "package", "执行 Maven package 并跳过测试。", {id}, "external");
    add("project_build_with_tests", "packageTest", "运行 Maven 测试并构建。", {id}, "external");
    add("project_start", "start", "启动普通或 Debug 实例，自动复用编译缓存，重置对应模式的运行日志。", {id,mode}, "external");
    add("project_restart", "restart", "请求优雅停止并重新启动，旧进程退出后重置日志。", {id,mode}, "external");
    add("project_stop", "stop", "请求优雅停止对应实例或取消其启动任务。", {id,mode}, "destructive");
    add("project_force_stop", "forceStop", "仅当实例正在等待停止时强制终止。若正在重启，终止后继续启动。", {id,mode}, "destructive");

    // Each schema fixes its own action. No generic runner or storage dispatch.
    function environment(name, action, description, shape, effect) {
        add("project_environment_" + name, "environment", description, shape, effect, action);
    }
    const kind = z.enum(["jdk", "maven"]);
    const path = z.string().trim().min(1).max(4096).describe("服务端本机目录");
    const toolId = z.string().min(1).max(128).describe("环境列表中工具的 id");
    const bindings = z.strictObject({jdk:z.string().max(128), maven:z.string().max(128)});
    environment("list", "list", "查看服务端共享的 JDK、Maven、默认值、扫描目录和当前任务进度。将 nextOffset 作为 offset 读取下一页。", {offset:seq.optional()});
    environment("check", "check", "检测启动配置可用的 JDK 和 Maven。profile 和 mavenProfile 是已绑定的工具 ID，null 表示自动匹配。", {id,revision}, "write");
    environment("versions", "versions", "查询适用于服务端的下载源和发行版本。JDK 传主版本，Maven 可省略版本查询所有系列。", {
        kind, version:z.string().trim().min(1).max(32).optional()
    }, "external");
    environment("scan", "scan", "扫描并登记 JDK 和 Maven。省略目录时快速扫描，完成情况由环境列表的 job 返回。", {path:path.optional()}, "write");
    environment("forget_root", "forgetRoot", "从工具扫描范围移除指定目录，保留文件和已登记工具。", {path}, "write");
    environment("add", "add", "登记服务端已有的 JDK 或 Maven 安装目录。", {kind,path}, "write");
    environment("download", "download", "按指定下载源和发行版本安装共享工具，不自动换源。用环境列表查看任务进度。", {
        kind, source:z.string().min(1).max(128), version:z.string().min(1).max(128)
    }, "external");
    environment("cancel", "cancel", "取消正在执行的 JDK 或 Maven 扫描、下载任务。", {id:z.string().min(1).max(128).describe("环境列表的 job.id")}, "write");
    environment("toggle_default", "default", "将工具设为所有项目共享的默认值。若已为默认则取消默认，不修改系统变量。", {id:toolId}, "write");
    environment("bind", "bind", "同时设置当前启动配置的 JDK 和 Maven。expected 填检测到的原绑定，bindings 填新绑定，自动匹配均写空字符串。", {
        id,revision,bindings,expected:bindings
    }, "write");
    environment("remove", "remove", "移除外部工具登记及对应绑定，保留磁盘文件。", {id:toolId}, "destructive");
    environment("delete", "delete", "永久删除本服务托管的安装及对应绑定。仅使用环境列表中同一条记录的 id 和 directory，占用时拒绝。", {
        id:toolId, directory:path
    }, "destructive");
}
