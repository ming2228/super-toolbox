import {z} from "zod";
import {redactGitText} from "../core/utils/git/redact.ts";
import {registerGitLocalTools} from "./gitLocalTools.js";
import {createHash} from "./native.js";

const text = z.string().min(1).max(4096).refine(s => !s.includes("\0"));
const hash = z.string().regex(/^[a-f0-9]{7,64}$/i);
const repoId = z.uuid().describe("git_list_repos 返回的仓库 ID");
const file = text.refine(s => !/^(?:[/\\]|[A-Za-z]:)|(?:^|[/\\])\.\.(?:[/\\]|$)/.test(s))
    .describe("仓库内的相对文件路径");
const worktree = text.optional().describe("可选，git_overview 列出的工作树路径");
const target = {remote:text, url:text.describe("git_remotes 返回的实际远端地址")};
// Explicit anonymous access is safe for public repositories. MCP cannot select, supply or bind identities.
const access = {
    selection:z.literal("anonymous").optional().describe("公开 HTTP(S) 仓库可显式选择匿名访问"),
    insecureConfirmed:z.boolean().optional().describe("仅在确认 HTTP 明文风险后设为 true")
};
const branchTarget = {...target, branch:text};
const transfer = {...branchTarget, current:text, head:hash};
const confirm = text.describe("确认目标，格式为远端名/分支名，如 origin/main");
const cursor = z.string().regex(/^[0-9a-f]{64}:[1-9][0-9]{0,9}$/).optional()
    .describe("大结果分段返回时传入上次的 nextCursor，按顺序拼接 jsonFragment");

// Neither a route nor a Git argument vector is accepted from the client.
// Reuse the same handlers, worktree checks, and optimistic guards as the UI.
export function registerGitTools(tool, tools) {
    function define(name, description, fields, effect, build) {
        const schema = z.strictObject(effect === "read" ? {...fields,cursor} : fields);
        tool("git",name,description,schema,()=>{throw Error("Git 需要 Rust 服务端");},effect);
        const entry = tools.get(name);
        if (entry) entry.gitRequest = ({cursor,...input}) => ({
            method:effect === "read" ? "GET" : "POST", query:{}, body:{}, ...build(input), cursor
        });
    }
    define("git_list_repos","列出 root 已登记的仓库及服务端路径。",{},"read",()=>({path:"git/repos"}));
    define("git_add_repo","登记服务器上已有的 Git 仓库，path 为绝对路径。",{path:text,name:text.optional()},
        "write",body=>({path:"git/repos",body}));
    define("git_clone","克隆到尚不存在的服务端绝对路径并登记。使用现有身份，地址不能包含密码或令牌。",{
        url:text,path:text,...access
    },"external",body=>({path:"git/clone",body}));
    for (const [name,description,fields,route] of [
        ["git_rename_repo","修改仓库在列表中的显示名称。",{name:text},"rename"],
        ["git_remove_repo","移除仓库登记，不删除磁盘文件。",{},"delete"]
    ]) define(name,description,{repoId,...fields},route==="delete"?"destructive":"write",
        ({repoId,...body})=>({path:"git/repos/"+repoId+"/"+route,body}));
    define("git_overview","查看仓库所有工作树和当前分支。",{repoId},"read",
        ({repoId})=>({path:"git/repos/"+repoId+"/overview"}));

    function add(name,description,fields,effect,build) {
        define(name,description,{repoId,worktree,...fields},effect,({repoId,worktree,...args})=>{
            const {route,body={},query={}} = build(args);
            return {path:"git/repos/"+repoId+"/"+route,body,query:{...query,worktree}};
        });
    }
    function read(name,description,route,fields={}) {
        add("git_"+name,description,fields,"read",args=>{
            const query={};
            for(const [key,value] of Object.entries(args)) {
                if (key !== "hash" || !route.includes(":hash"))
                    query[key]=typeof value==="boolean" ? (value?"1":"0") : String(value);
            }
            return {route:route.replace(":hash",args.hash),query};
        });
    }
    read("branches","列出本地分支、当前 HEAD 及未完成的 Git 操作。","branches");
    read("status","查看工作区和暂存区改动，version 用于提交、放弃和保存 Stash。","selection");
    read("diff","查看单个改动文件的差异，可仅看暂存版本。","selection/diff",{path:file,stagedOnly:z.boolean().optional()});
    read("log","查看提交历史。all 查询所有分支，search 搜索说明，author 改为按作者搜索，skip 跳过已读提交。","log",{
        all:z.boolean().optional(),search:text.optional(),author:z.boolean().optional(),skip:z.int().nonnegative().optional()
    });
    read("commit_files","列出一次提交涉及的文件。","commits/:hash/files",{hash});
    read("commit_diff","查看一次提交中单个文件的差异。","commits/:hash/diff",{hash,path:file});
    read("commit_patch","读取一次提交的完整补丁。","commits/:hash/patch",{hash});
    read("compare","比较两个提交，不传 path 列出文件，传入时查看该文件差异。","compare",{from:hash,to:hash,path:file.optional()});
    read("conflict","读取冲突文件的各方内容与解决所需的版本。","conflict",{path:file});
    add("git_operations","查看分支及提交哈希、Stash、Cherry-pick 和工作区版本。",{},"read",
        ()=>({route:"operations",query:{selection:"1"}}));
    read("stash_list","查看 Stash 列表、索引和恢复限制。","stash/list");
    read("stash_files","查看指定 Stash 涉及的文件。","stash/files",{hash});
    read("stash_diff","查看 Stash 文件差异，kind 取自 git_stash_files。","stash/diff",
        {hash,path:file,kind:z.enum(["tracked","index","untracked"])});
    registerGitLocalTools(add);

    read("remotes","查看远端地址、跟踪分支、当前提交和领先落后数量。","remote");
    function remote(name,description,action,fields,effect="external") {
        add("git_"+name,description,effect === "write" ? fields : {...fields,...access},effect,args=>({route:"remote",body:{...args,action}}));
    }
    remote("remote_add","添加远端，地址不能包含密码或令牌。","add",target,"write");
    remote("remote_test","用已有身份测试远端是否可读。","test",target);
    remote("fetch","抓取远端并清理已失效的远程跟踪引用。","fetch",target);
    remote("track","设置本地分支跟踪指定的远程分支。hash 为远程跟踪提交，create 表示新建本地分支。",
        "track",{...branchTarget,local:text,hash,create:z.boolean()},"write");
    remote("pull","将当前分支快进到上游，保留不冲突的本地改动。current、head、目标分支取自 git_remotes。","pull",transfer);
    remote("push","推送已核对的当前提交到目标分支，不强制覆盖。先用 git_remotes 检查目标。","push",{...transfer,confirm});
    remote("remote_delete_branch","删除指定远程分支，仅当远端仍指向已确认的 hash 时生效。","delete",{...branchTarget,hash,confirm});
}

export function gitFailure(message) {
    return {isError:true,content:[{type:"text",text:redactGitText(message || "Git 操作失败").slice(0,1500)}]};
}

export async function executeGitTool(dispatch,{cursor,...input}) {
    const response = await dispatch(input);
    if (!response.success) return gitFailure(response.message);
    let data = response.result ?? {success:true};
    // Only return transport targets and branch state, never credential choices or helper settings.
    if (input.method==="GET" && input.path.endsWith("/remote")) {
        const {current,head,upstream,counts,branches,remotes} = data;
        data={current,head,upstream,counts,branches,remotes:remotes.map(({name,url})=>({name,url}))};
    }
    if (Array.isArray(data)) data={items:data};
    else if (typeof data!=="object") data={value:data};
    const json=JSON.stringify(data);
    if (input.method==="GET" && (cursor || json.length>96000)) {
        const digest=createHash("sha256").update(json).digest();
        const offset=cursor ? Number(cursor.slice(65)) : 0;
        if (cursor && (cursor.slice(0,64)!==digest || offset>=json.length))
            return gitFailure("结果已变化，请从第一页重新读取");
        let end=Math.min(offset+24000,json.length);
        if (end<json.length && /[\uD800-\uDBFF]/.test(json[end-1])) end--;
        data={jsonFragment:json.slice(offset,end),offset,total:json.length,
            nextCursor:end<json.length?digest+":"+end:undefined};
    } else if (json.length>96000) {
        // Never replay a write to paginate it. Keep conflict state even for large branch lists.
        const operation=data.merge ?? data.revert ?? data.cherryPick;
        data={truncated:true,status:data.status,current:data.current,head:data.head,
            conflictCount:operation?.conflicts?.length,notice:"请调用 git_branches 或 git_status 查看当前状态，勿重复执行写操作。"};
    }
    return {structuredContent:data,content:[{type:"text",text:JSON.stringify(data)}]};
}
