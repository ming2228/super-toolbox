import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {accountOptions, httpsOrigin, matchesTarget} from "./gitAccountsModel.ts";

describe("HTTPS 服务账号", () => {
	it("规范化主机名和默认端口，保留独立服务端口", () => {
		assert.equal(httpsOrigin(" HTTPS://Example.com:443/ "), "https://example.com");
		assert.equal(httpsOrigin("https://example.com:9443"), "https://example.com:9443");
	});
	it("不把仓库地址、内嵌凭据或不安全协议作为服务地址", () => {
		for (const input of ["https://host/a.git", "https://user@host", "http://host", "https://host?q=x", "https://host:0", "https://host:65536", "https://a..example", "https://a-.example"]) {
			assert.equal(httpsOrigin(input), "");
		}
	});
	it("只展示对应服务的账号，自动匹配先使用已有仓库凭据", () => {
		const origin = "https://example.com";
		const account = {origin, username: "one", id: "a", available: true, isDefault: true, uses: 0};
		const info = {origin, selection: "auto", accounts: [
			account, {...account, id: "b", origin: origin + ":9443"}, {...account, id: "c", available: false, isDefault: false}
		]};
		const options = accountOptions(info);
		assert.deepEqual(options.map(x => x.value), ["auto", "a", "c", "system"]);
		assert.match(options[0].label, /one · 服务默认/);
		assert.equal(options[2].disabled, true);
		assert.match(accountOptions({...info, legacyUser: "prev"})[0].label, /prev · 仓库凭据/);
		assert.match(accountOptions({...info, accounts: []})[0].label, /系统凭据管理器/);
	});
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
