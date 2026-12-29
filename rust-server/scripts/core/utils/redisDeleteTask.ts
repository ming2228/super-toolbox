import {createHash, randomUUID} from "../../storage/native.js";
import type Redis from "../../storage/redis.js";
import {getVaultDb} from "./vaultDb.js";
import {getRedisAccountForConnect} from "./redisAccountStore.js";
import {parseRedisConnectionScope} from "./redisConnectionScope.js";
import {buildRawPrefix, escapeGlobSegment, matchRedisGlob, resolveDelimiter} from "./redisKeyTreeScan.js";

type Client = Pick<Redis, "scanForDelete" | "unlink">;
type Rule = {path:string[]; selected:boolean};
type Input = {action:string; taskId?:string; filterPattern?:string; folders?:Rule[]; prefixes?:string[]; keys?:{key:string; selected:boolean}[]};
type Config = ReturnType<typeof getRedisAccountForConnect>;
const BATCH = 500;
const expiry = 10 * 60 * 1000;
function invalid(message:string):never {
	throw Object.assign(new Error(message), {statusCode:400});
}

export function deletionPlan(input:Input, delimiter:string) {
	const {folders=[], keys=[], prefixes=[], filterPattern=""} = input;
	if (!Array.isArray(folders) || !Array.isArray(keys) || !Array.isArray(prefixes) || typeof filterPattern !== "string")
		invalid("删除范围格式无效");
	if (prefixes.some(prefix => typeof prefix !== "string" || !prefix.length)) invalid("删除前缀不能为空");
	const literalPrefixes = [...new Set(prefixes)];
	const paths = new Map<string,boolean>();
	const exact = new Map<string,boolean>();
	for (const rule of folders) {
		if (!Array.isArray(rule?.path) || !rule.path.length || typeof rule.selected !== "boolean" ||
			rule.path.some(s => typeof s !== "string" || !s || s.includes(delimiter))) invalid("无效的文件夹路径");
		const prefix = buildRawPrefix(rule.path, delimiter);
		if (paths.has(prefix)) invalid("文件夹选择重复");
		paths.set(prefix, rule.selected);
	}
	for (const rule of keys) {
		if (typeof rule?.key !== "string" || !rule.key || typeof rule.selected !== "boolean" || exact.has(rule.key))
			invalid("无效或重复的 Key");
		exact.set(rule.key, rule.selected);
	}
	const roots = new Set(literalPrefixes);
	for (const [prefix,selected] of paths) if (selected) roots.add(prefix);
	const explicit = [...exact].filter(([,yes]) => yes).map(([key]) => key);
	if (!roots.size && !explicit.length) invalid("请先选择要删除的 Key、文件夹或前缀");
	// A single cursor covers overlapping prefixes, folders and exact names.
	const [root] = roots;
	const pattern = roots.size === 1 && explicit.every(key => key.startsWith(root)) ? escapeGlobSegment(root) + "*" : "*";
	const matches = (key:string) => {
		let selected = exact.get(key);
		if (selected === undefined) {
			for (let i = key.indexOf(delimiter); i >= 0; i = key.indexOf(delimiter, i + delimiter.length)) {
				const choice = paths.get(key.slice(0,i + delimiter.length));
				if (choice !== undefined) selected = choice;
			}
		}
		selected ??= literalPrefixes.some(prefix => key.startsWith(prefix));
		return selected && (!filterPattern.trim() || matchRedisGlob(key,filterPattern));
	};
	return {matches, pattern, scan:roots.size > 0, explicit:roots.size ? [] : explicit};
}

function connection(scope:string) {
	const {connectionId, db} = parseRedisConnectionScope(scope);
	const cfg:Config = getRedisAccountForConnect(connectionId);
	const delimiter = resolveDelimiter(cfg.keyDelimiter);
	return {cfg, delimiter, target:JSON.stringify([cfg.host,cfg.port,cfg.tls,cfg.username,db ?? cfg.db,delimiter])};
}

function newTask(scope:string, input:Input, owner?:string) {
	const {delimiter,target} = connection(scope);
	return {taskId:randomUUID(), scope, owner, target, plan:deletionPlan(input,delimiter), touched:Date.now(),
		cursor:"0", offset:0, scanned:0, skipped:0, deleted:0};
}
type Task = ReturnType<typeof newTask>;
// One storage worker serializes steps per account. A restart discards in-flight
// cursors so no interrupted Redis write is retried from an old SQLite snapshot.
const active = new Map<string,Task>();
function finish(task:Task, stopped=false, error?:string) {
	active.delete(task.taskId);
	getVaultDb().prepare("DELETE FROM loop_data.redis_delete_run WHERE task_id=?").run(task.taskId);
	return progress(task,true,stopped,error);
}
function progress(task:Task,done=false,stopped=false,error?:string) {
	const {taskId,scanned,deleted,skipped} = task;
	return {taskId,scanned,deleted,skipped,done,stopped,error};
}

async function removePage(task:Task, client:Client, keys:string[]) {
	task.scanned += keys.length;
	const candidates = keys.filter(task.plan.matches);
	for (let i=0; i<candidates.length; i+=BATCH) {
		const chunk = candidates.slice(i,i+BATCH);
		const names = new Map(chunk.map(key => [createHash("sha256").update(task.taskId + ":" + key).digest(),key]));
		// Reserve before issuing UNLINK, including duplicates in the same scan page.
		// Never retry a name after an ambiguous write or a concurrent reinsertion.
		const rows = getVaultDb().prepare(`INSERT OR IGNORE INTO loop_data.redis_delete_seen(task_id,key_hash)
			SELECT ?,value FROM json_each(?) RETURNING key_hash`)
			.all(task.taskId, JSON.stringify([...names.keys()])) as {key_hash:string}[];
		task.skipped += chunk.length - rows.length;
		if (rows.length) task.deleted += await client.unlink(...rows.map(row => names.get(row.key_hash)!));
	}
}

export const MAX_DELETE_TASKS = 32;
export async function deleteTask(scope:string, input:Input, getClient:(scope:string,cfg:Config)=>Promise<Client>, owner?:string) {
	const now = Date.now();
	for (const job of active.values()) if (now - job.touched > expiry) finish(job,true);
	if (input?.action === "start") {
		if (active.size >= MAX_DELETE_TASKS) invalid("删除任务过多，请先结束已有任务");
		const task = newTask(scope,input,owner);
		const db = getVaultDb();
		// Clients may disappear without sending stop. Clear abandoned records, including
		// those left by a previous service process, without touching live tasks.
		db.prepare("DELETE FROM loop_data.redis_delete_run WHERE expires <= ?").run(now);
		// One connection owns the HTTP and MCP cursors. A worker restart
		// drops its temp table, so old leases cannot block a fresh task.
		db.exec("CREATE TEMP TABLE IF NOT EXISTS redis_worker_tasks(task_id TEXT PRIMARY KEY)");
		db.prepare("DELETE FROM temp.redis_worker_tasks WHERE task_id NOT IN (SELECT task_id FROM loop_data.redis_delete_run)").run();
		const {n} = db.prepare("SELECT count(*) AS n FROM temp.redis_worker_tasks").get() as {n:number};
		if (n >= MAX_DELETE_TASKS) invalid("删除任务过多，请先结束已有任务");
		db.prepare("INSERT INTO loop_data.redis_delete_run(task_id,expires) VALUES(?,?)").run(task.taskId, now + expiry);
		db.prepare("INSERT INTO temp.redis_worker_tasks VALUES(?)").run(task.taskId);
		active.set(task.taskId,task);
		return progress(task);
	}
	const task = active.get(input?.taskId ?? "");
	if (!task || task.scope !== scope || task.owner !== owner) invalid("删除任务已结束、已过期或不属于当前数据库或调用方");
	if (input.action === "progress") return progress(task);
	if (input.action === "stop") return finish(task,true);
	if (input.action !== "step") invalid("无效的删除操作");
	try {
		const {cfg,target} = connection(scope);
		if (target !== task.target) invalid("连接或分隔符已变化，已停止删除");
		const lease = getVaultDb().prepare("UPDATE loop_data.redis_delete_run SET expires=? WHERE task_id=? AND expires>?")
			.run(now + expiry,task.taskId,now);
		if (!lease.changes) invalid("删除任务已过期，已停止删除");
		const client = await getClient(scope,cfg);
		if (task.plan.scan) {
			const [next,keys] = await client.scanForDelete(task.cursor,"MATCH",task.plan.pattern,"COUNT",BATCH);
			await removePage(task,client,keys);
			task.cursor = next;
			if (next === "0") return finish(task);
		} else {
			const page = task.plan.explicit.slice(task.offset,task.offset+BATCH);
			await removePage(task,client,page);
			task.offset += page.length;
			if (task.offset >= task.plan.explicit.length) return finish(task);
		}
		task.touched = Date.now();
		return progress(task);
	} catch (error) {
		// Commit cleanup and report partial progress. Redis writes cannot roll back with SQLite.
		return finish(task,true,error instanceof Error ? error.message : "删除失败，任务已停止");
	}
}
