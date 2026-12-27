import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {assignedTargets, httpsOrigin, matchesTarget} from "./gitAccountsModel.ts";

describe("HTTP 和 HTTPS 服务账号", () => {
	it("规范化主机名和默认端口，保留独立服务端口", () => {
		assert.equal(httpsOrigin(" HTTPS://Example.com:443/ "), "https://example.com");
		assert.equal(httpsOrigin("HTTP://EXAMPLE.com:80"), "http://example.com");
		assert.equal(httpsOrigin("http://example.com:443"), "http://example.com:443");
		assert.equal(httpsOrigin("https://example.com:9443"), "https://example.com:9443");
	});
	it("不把仓库地址、内嵌凭据或不支持的协议作为服务地址", () => {
		for (const input of ["https://host/a.git", "https://user@host", "ftp://host", "https://host?q=x", "https://host:0", "https://host:65536", "https://a..example", "https://a-.example"]) {
			assert.equal(httpsOrigin(input), "");
		}
	});
});

it("只列出主动绑定该账号且服务地址完全匹配的远端", () => {
	const account = {id: "a", username:"user", origin: "http://example.com", isDefault:true, available:true, uses:1};
	const target = {repoId:"r", repoName:"repo", remote:"origin", url:"http://example.com:80/team/a.git", selection:"a"};
	assert.deepEqual(assignedTargets([target, {...target, selection:"b"}, {...target, selection:undefined},
		{...target, url:"https://example.com/team/a.git"}, {...target, url:"http://example.com:81/team/a.git"}], account), [target]);
});

it("按指定账号的服务筛选测试仓库，不接受内嵌凭据、子域名或其他端口", () => {
	const origin = "https://git.example";
	assert.ok(matchesTarget("https://GIT.example:443/group/a.git", origin));
	for (const url of ["https://git.example", "http://git.example/a", "https://u@git.example/a", "https://x.git.example/a",
		"https://git.example:8443/a", "https://git.example/a?token=x", "git@git.example:a.git"]) {
		assert.equal(matchesTarget(url, origin), false);
	}
	assert.ok(matchesTarget("ssh://git@git.example:2222/repo.git"));
	assert.ok(matchesTarget("git@git.example:repo.git"));
	assert.equal(matchesTarget("ssh://git:secret@git.example/a"), false);
	assert.equal(matchesTarget("https://git.example/a.git"), false);
});
