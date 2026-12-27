import {test} from "node:test";
import assert from "node:assert/strict";
import {accountSummary, authenticatedOperation, authFeedback, protocolCandidate, serviceAccounts, withAuthentication, type CredentialChoice} from "./gitRemoteAuth.ts";
import {accountStatus} from "./gitAccountsModel.ts";

const origin = "https://git.example";
const single = {origin, username:"one", id:"a", available:true, isDefault:false, uses:0};
const fallback = {...single, username:"two", id:"b", isDefault:true};
const info = {origin, accounts:[single, fallback], selection:"auto"};
const success = {code:200, success:true, message:""};
const failure = (code: number) => ({code, success:false, message:"error"});

test("已保存账号的验证状态与凭证缺失、绑定关系独立展示", () => {
	const unverified = {...single, verified:false};
	assert.equal(accountStatus(unverified), "未验证");
	assert.equal(accountStatus({...single, verified:true}), "已验证");
	assert.equal(accountStatus({...single, verified:true, available:false}), "凭证缺失");
	assert.equal(accountSummary({...info, selection:"a", accounts:[unverified]}), "one · 已绑定 · 未验证");
});

test("匿名操作后的保存反馈优先采用身份验证结果，明确拒绝和保存失败不重试 Git 操作", async () => {
	assert.match(authFeedback({authenticated:false, authStatus:"verified"})!.text, /已验证/);
	assert.match(authFeedback({authenticated:false, authStatus:"unverified"})!.text, /已保存并绑定.*尚未验证/);
	assert.match(authFeedback({authenticated:false, authStatus:"bound"})!.text, /绑定/);
	assert.equal(authFeedback({authenticated:false}), undefined);
	assert.equal(authFeedback({authWarning:"系统凭据库不可用"})?.text, "系统凭据库不可用");
	const outcome = {...success, result:{authStatus:"invalid" as const, authWarning:"账号不符。"}};
	const response = await withAuthentication(async () => outcome, async () => assert.fail("不应重新执行已完成的操作"));
	assert.match(authFeedback(response?.result)?.text ?? "", /账号不符.*修改认证/);
});

test("账户按协议、域名、端口筛选，唯一账号也不能自动视为默认", () => {
	const accounts = [single, {...single, origin:"http://git.example"}, {...single, origin:origin + ":9443"}];
	assert.deepEqual(serviceAccounts("https://Git.Example:443/org/repo", accounts), [single]);
	assert.deepEqual(serviceAccounts("http://git.example:80/org/repo", accounts), [accounts[1]]);
	assert.deepEqual(serviceAccounts("https://user@git.example/org/repo", accounts), []);
	assert.deepEqual(serviceAccounts("https://other.git.example/org/repo", accounts), []);
	assert.equal(accountSummary({...info, accounts:[single]}), "未指定");
	assert.equal(accountSummary(info), "two · 服务默认");
	assert.equal(accountSummary({...info, legacyUser:"old"}), "old · 仓库凭证");
	assert.equal(accountSummary({...info, selection:"a"}), "one · 已绑定");
	assert.equal(accountSummary({...info, selection:"gone"}), "绑定的凭证不可用");
});

test("切换协议保留仓库路径并去除原协议的端口和 SSH 用户名", () => {
	assert.equal(protocolCandidate("ssh://git@host:2222/group/repo.git", "https"), "https://host/group/repo.git");
	assert.equal(protocolCandidate("git@host:team/repo.git", "http"), "http://host/team/repo.git");
	assert.equal(protocolCandidate("https://host:9443/group/repo.git", "ssh"), "git@host:group/repo.git");
	assert.equal(protocolCandidate("https://user:secret@host/repo.git", "ssh"), "");
});

test("自动请求成功不弹窗，网络错误不重试", async () => {
	for (const response of [success, failure(409), failure(500)]) {
		const result = await withAuthentication(async choice => {
			assert.equal(choice, undefined);
			return response;
		}, async () => assert.fail("不应弹出凭证选择"));
		assert.equal(result, response);
	}
});

test("无默认和认证失败都必须经用户确认，每次只提交新选择", async () => {
	const sent: (CredentialChoice | undefined)[] = [];
	const requested: number[] = [];
	const responses = [failure(428), failure(422), success];
	const result = await withAuthentication(async choice => {
		sent.push(choice);
		return responses.shift()!;
	}, async response => {
		requested.push(response!.code);
		return {selection: response?.code === 428 ? "a" : "anonymous"};
	});
	assert.equal(result, success);
	assert.deepEqual(sent, [undefined, {selection:"a"}, {selection:"anonymous"}]);
	assert.deepEqual(requested, [428, 422]);
});

test("修改认证先选择，取消重试时不再请求", async () => {
	const sent: (CredentialChoice | undefined)[] = [];
	const result = await withAuthentication(async choice => {
		sent.push(choice);
		return failure(422);
	}, async response => response ? undefined : {selection:"system"}, true);
	assert.equal(result, undefined);
	assert.deepEqual(sent, [{selection:"system"}]);
});

test("改协议时必须先验证并替换旧地址，失败不推送，成功保留原分支和提交", async () => {
	const guard = {url:origin + "/repo.git", remote:"origin", confirm:"origin/main", head:"abc"};
	const candidate = "git@git.example:repo.git";
	const auth = {ssh:"key" as const, helper:"none", key:"work"};
	const requests: [string, object][] = [];
	const op = authenticatedOperation("push", guard, async (action, body) => {
		requests.push([action, body]);
		return requests.length === 1 ? failure(422) : success;
	});
	const choice = {candidate, auth, bind:true, isDefault:true};
	await op.send(choice);
	assert.equal(op.currentUrl(), guard.url);
	assert.deepEqual(requests.map(([name]) => name), ["edit"]);
	await op.send(choice);
	assert.equal(op.currentUrl(), candidate);
	assert.deepEqual(requests.map(([name]) => name), ["edit", "edit", "push"]);
	assert.deepEqual(requests[1][1], {remote:"origin", url:guard.url, newUrl:candidate, auth, bind:false,
		isDefault:false, credentials:undefined, insecureConfirmed:false});
	assert.deepEqual(requests[2][1], {...guard, url:candidate, auth, bind:true, isDefault:true, insecureConfirmed:false});
});

test("克隆重试切换到 HTTP 不修改当前仓库，传递风险提示标记", async () => {
	const url = "http://git.example/repo.git";
	const op = authenticatedOperation("clone", {url:origin + "/repo.git"}, async (action, body) => {
		assert.equal(action, "clone");
		assert.deepEqual(body, {url, selection:"anonymous", insecureConfirmed:true});
		return success;
	});
	await op.send({candidate:url, selection:"anonymous"});
});
