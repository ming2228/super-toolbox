import {z} from "zod";

const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const hash = z.string().regex(/^[0-9a-fA-F]{7,64}$/).describe("git_log 返回的目标提交哈希");
const snapshot = z.string().regex(/^[0-9a-f]{64}$/);
const version = snapshot.describe("git_status 的 version 或 git_operations 的 selection.version");
const path = z.string().max(4096).regex(/^[^\0]+$/)
    .refine(value => !/^(?:[/\\]|[A-Za-z]:)|(?:^|[/\\])\.\.(?:[/\\]|$)/.test(value))
    .describe("列表中原样返回的仓库相对文件路径");
const branch = z.string().min(1).refine(value =>
    !/^(-|HEAD$|@$)|[\s\x00-\x1f\x7f~^:?*\[\\]|\.\.|@\{|\/$|\.$/.test(value) &&
    value.split("/").every(part => part && !part.startsWith(".") && !part.endsWith(".lock")));
const guard = {
    branch: branch.describe("当前分支名，取自 git_operations 或 git_branches 的 current"),
    head: oid.describe("同一次查询返回的当前 head 完整哈希")
};
const source = {
    ...guard, source: branch.describe("git_operations 中所选本地分支的 name"),
    sourceHead: oid.describe("所选本地分支对应的 hash")
};
const revert = {...guard, commit: oid.describe("git_branches 返回的 revert.commit")};
const pick = {...guard, commit: oid.describe("git_operations 返回的 cherryPick.commit"), version};
const stash = {
    ...guard, hash: oid.describe("git_stash_list 中记录的 hash"),
    index: z.int().nonnegative().describe("同一条 Stash 记录的 index")
};

export function registerGitLocalTools(add) {
    function post(name, route, description, fields, effect, check) {
        add(name, description, fields, effect, ({repoId, worktree, ...body}) => {
            check?.(body);
            return {route, body};
        });
    }

    post("git_commit", "commit", "按 git_status 的文件列表提交，可能运行仓库钩子。完成合并时须提交全部已暂存结果。", {
        title: z.string().trim().min(1).regex(/^[^\r\n\0]+$/),
        description: z.string().regex(/^[^\0]*$/).optional(),
        version, paths: z.array(path).refine(paths => new Set(paths).size === paths.length),
        stagedOnly: z.boolean().describe("true 仅提交暂存版本，false 提交所选文件的工作区版本")
    }, "external", ({paths, stagedOnly}) => {
        // A merge resolved entirely to HEAD can have no staged paths.
        if (!paths.length && !stagedOnly) throw Error("请选择要提交的文件");
    });
    post("git_discard", "discard", "放弃单个文件的暂存及工作区修改。新增文件会从磁盘删除。已初始化且干净的子模块恢复到父仓库 HEAD 记录的提交，需要切换时将分离 HEAD。", {path, version}, "destructive");
    post("git_switch", "switch", "仅在工作区和暂存区干净时切换到已存在的本地分支。", {
        branch, ignoreConfirmed: z.boolean().optional().describe("仅在提示忽略规则将变化且用户明确确认后设置为 true")
    }, "write");
    post("git_merge", "merge", "将本地 branch 合并到当前 targetBranch。出现冲突时解决后用 git_commit 完成合并。",
        {branch, targetBranch: branch}, "external");
    post("git_merge_abort", "merge/abort", "中止当前 targetBranch 上的合并，放弃冲突解决结果。", {targetBranch: branch}, "destructive");
    post("git_conflict_resolve", "conflict/resolve", "解决并暂存一处文件冲突。选中已删除的一侧会删除文件。", {
        path, version: snapshot.describe("git_conflict 返回的该文件的 version"),
        choice: z.enum(["ours", "theirs", "manual"]),
        content: z.string().regex(/^[^\0]*$/).refine(text => Buffer.byteLength(text) <= 1024 * 1024)
            .optional().describe("仅 manual 必填，完整文本最多 1 MiB")
    }, "destructive", ({choice, content}) => {
        if ((choice === "manual") !== (content !== undefined)) throw Error("只有 manual 方式需要提交完整 content");
    });

    post("git_revert", "revert", "创建新提交撤销指定提交。撤销合并提交时以第一父提交为主线。", {...guard, hash}, "external");
    post("git_revert_continue", "revert/continue", "解决并暂存所有冲突后继续撤销提交。", revert, "external");
    post("git_revert_abort", "revert/abort", "中止撤销提交，放弃冲突解决结果。", revert, "destructive");
    post("git_reset", "reset", "重置当前分支。soft 保留暂存和工作区，mixed 重置暂存区，hard 还会丢弃已跟踪文件的修改。", {
        ...guard, hash, mode: z.enum(["soft", "mixed", "hard"]),
        discardChanges: z.boolean().optional().describe("hard 重置必须显式传入 true")
    }, "destructive", ({mode, discardChanges}) => {
        if (mode === "hard" && discardChanges !== true) throw Error("hard 重置需要确认 discardChanges=true");
    });
    post("git_cherry_pick", "cherry-pick", "将单个非合并提交拣选到当前分支。", {...guard, hash: oid}, "external");
    post("git_cherry_pick_continue", "cherry-pick/continue", "提交全部已暂存的解决结果，完成拣选。", pick, "external");
    post("git_cherry_pick_abort", "cherry-pick/abort", "中止拣选，放弃冲突解决结果。", pick, "destructive");

    post("git_branch_create", "branches/create", "基于 source 创建名为 name 的本地分支，保持当前分支。", {...source, name: branch}, "write");
    post("git_branch_rename", "branches/rename", "将本地分支 source 重命名为 name。", {...source, name: branch}, "destructive");
    post("git_branch_delete", "branches/delete", "删除已合入当前分支的本地分支 source。", source, "destructive");
    post("git_stash_push", "stash/push", "将修改和未跟踪文件保存到 Stash，并清理工作区及暂存区。", {
        ...guard, version, message: z.string().regex(/^[^\0\r\n]*$/).optional()
    }, "destructive");
    post("git_stash_apply", "stash/apply", "恢复修改及暂存状态，保留 Stash 记录。", {...stash, index: stash.index.optional()}, "write");
    post("git_stash_pop", "stash/pop", "恢复修改及暂存状态，成功后移除 Stash 记录。返回 kept 时已恢复，勿重复执行。", stash, "destructive");
    post("git_stash_drop", "stash/drop", "只删除 Stash 记录，不恢复修改。branch 和 head 取自 git_stash_list 的 current 和 head。", {
        ...stash, branch: branch.nullable(), head: oid.or(z.literal("")).nullable()
    }, "destructive");
}
