// Run against an isolated standalone Web server with NT_URL and NT_PASSWORD set.
// Requires Playwright on NODE_PATH and Chrome. No desktop or personal browser profile.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";

const {NT_URL: origin, NT_PASSWORD: password} = process.env;
assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin) && new URL(origin).origin === origin, "Expected loopback test origin");
assert.ok(password, "Missing NT_PASSWORD");
delete process.env.NT_PASSWORD;
const {chromium} = createRequire(import.meta.url)("playwright");
const names = ["testA", "testB", "testC"];
const fixture = "Collab-" + randomUUID().slice(0, 10);
const requestName = fixture + "-request";
const url = origin + "/" + fixture;
const browser = await chromium.launch({channel: "chrome", headless: true});
const button = (scope, name) => scope.getByRole("button", {name, exact: true});
const confirm = scope => button(scope, /^(确\s*(定|认)|OK)$/).click();
const tab = (scope, name) => scope.getByRole("tab", {name}).click();
const dialog = page => page.getByRole("dialog");
const collabPath = "/httpClient/collab";

async function login(username, secret) {
    const page = await browser.newPage({viewport: {width: 1600, height: 1050}, serviceWorkers: "block"});
    page.setDefaultTimeout(15000);
    await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.goto(origin + "/?server=" + encodeURIComponent(origin));
    assert.equal(await page.locator("#server").inputValue(), origin);
    await page.locator("#username").fill(username);
    try {
        await page.locator("#password").fill(secret);
        await page.locator("button[type=submit]").click();
        await button(page, "当前用户 " + username).waitFor();
    } catch {
        // Playwright's fill error may include the supplied value.
        throw Error("Web login failed for " + username);
    }
    return page;
}

async function call(page, path, body, method = body ? "POST" : "GET") {
    return page.evaluate(async ({origin, path, body, method}) => {
        if (location.origin !== origin || new URL(path, origin).origin !== origin) throw Error("Unexpected origin");
        const token = JSON.parse(localStorage.getItem("node-tools:account-session:web:" + encodeURIComponent(origin)))?.token;
        if (!token) throw Error("Missing Web session");
        const res = await fetch(path, {method, redirect: "error", mode: "same-origin",
            headers: {"content-type": "application/json", "x-node-tools-account": token},
            body: JSON.stringify(body)});
        return res.json();
    }, {origin, path, body, method});
}

async function api(page, path, ...args) {
    const packet = await call(page, path, ...args);
    assert.equal(packet.success, true, path + " failed (" + packet.code + ")");
    return packet.result;
}
const http = (page, path, ...args) => api(page, "/httpClient/" + path, ...args);
const overview = page => api(page, collabPath, {action: "overview"});
const change = (page, body) => api(page, "/accounts/change", body);
const tree = page => api(page, "/accounts/tree");
const requestPath = id => "requests/" + encodeURIComponent(id);
const get = (page, id) => http(page, requestPath(id));
const put = (page, id, patch) => http(page, requestPath(id), patch, "PUT");
const del = (page, id) => http(page, requestPath(id), undefined, "DELETE");

async function checkResponse(page, path, action, click) {
    const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + path && r.request().method() === "POST" &&
            (!action || r.request().postDataJSON()?.action === action)),
        click()
    ]);
    const packet = await response.json();
    assert.equal(packet.success, true, (action || path) + " failed (" + packet.code + ")");
    return packet.result;
}

async function openHttp(page) {
    await page.goto(origin + "/http-client");
    await button(page, "环境变量").waitFor();
}

async function createCollection(page) {
    await openHttp(page);
    await button(page, "添加").first().click();
    await page.getByRole("menuitem", {name: "集合", exact: true}).click();
    await dialog(page).getByRole("textbox").fill(fixture);
    return checkResponse(page, "/httpClient/collections", null, () => confirm(dialog(page)));
}

async function openCollab(page, section) {
    await openHttp(page);
    await button(page, /^协\s*作/).click();
    const modal = dialog(page);
    if (section === "trash") {
        await tab(modal, /回收站/);
    } else if (section === "accept") {
        await tab(modal, /合并审核/);
        await modal.locator(".ant-select").click();
        await page.locator(".ant-select-item-option:visible").filter({hasText: fixture}).click();
    } else {
        await modal.locator(".ant-select").click();
        await page.locator(".ant-select-item-option:visible").filter({hasText: fixture}).click();
        await tab(modal, {publish: /待发布/, update: /可用更新/, submit: /个人修改/,
            visibility: /字段可见性/, override: /共享值与个人覆盖/}[section]);
    }
    return modal;
}

async function descriptionRow(page, section) {
    const modal = await openCollab(page, section);
    await modal.getByPlaceholder("搜索路径、字段或参数名").fill(requestName + " description");
    return modal.getByRole("row").filter({hasText: requestName}).filter({hasText: "描述"});
}

async function hideDescription(page, id) {
    const description = "hidden-" + randomUUID();
    await put(page, id, {description});
    const row = await descriptionRow(page, "visibility");
    await row.getByText(description, {exact: true}).waitFor();
    await button(row, /^隐\s*藏$/).click();
    await checkResponse(page, collabPath, "visibility", () => confirm(page.locator(".ant-popconfirm:visible")));
    await button(row, "设为可见").waitFor();
    return description;
}

async function overrideDescription(page, id, collection, hidden) {
    const row = await descriptionRow(page, "override");
    const read = () => api(page, collabPath, {action: "diff", collectionId: collection.id, owner: collection.owner});
    await row.getByText("加密数据", {exact: true}).waitFor();
    assert.equal(JSON.stringify(await read()).includes(hidden), false);
    assert.equal((await get(page, id)).description, "加密数据");
    for (const value of ["personal-" + fixture, ""]) {
        await button(row, /^(覆\s*盖|编\s*辑)$/).click();
        const editor = dialog(page).filter({has: button(page, "保存个人覆盖")});
        await editor.getByRole("textbox").fill(value);
        await checkResponse(page, collabPath, "override", () => button(editor, "保存个人覆盖").click());
        await editor.waitFor({state: "hidden"});
        await row.getByText(value || "（空字符串）", {exact: true}).waitFor();
        assert.equal((await get(page, id)).description, value);
    }
    await button(row, /^重\s*置$/).click();
    await checkResponse(page, collabPath, "override", () => confirm(page.locator(".ant-popconfirm:visible")));
    await row.getByText("跟随共享值", {exact: true}).waitFor();
    assert.equal((await get(page, id)).description, "加密数据");
    assert.equal(JSON.stringify(await read()).includes(hidden), false);
}

async function commit(page, action) {
    const modal = await openCollab(page, action);
    const label = {publish: "发布所选变更", submit: "提交合并申请", accept: "合入工作区", update: "接受所选更新"}[action];
    const panel = modal.locator(".ant-tree:visible");
    if (action === "update") {
        await panel.locator(".ant-tree-treenode").filter({hasText: "方法"}).locator(".ant-tree-checkbox").click();
        await modal.getByText(/已选 1 \//).waitFor();
    } else {
        await panel.locator(".ant-tree-checkbox").first().click();
        if (action !== "accept") await modal.getByPlaceholder("变更说明").fill(fixture + "-" + action);
    }
    await button(modal, label).click();
    await checkResponse(page, collabPath, action, () => confirm(page.locator(".ant-popconfirm:visible")));
}

async function share(page, users, name, editor) {
    await page.goto(origin + "/accounts");
    await tab(page, "数据共享");
    for (const user of users) await page.getByRole("checkbox", {name: user, exact: true}).check();
    await page.getByRole("checkbox", {name: "共享 " + name, exact: true}).check();
    if (editor) await page.getByRole("checkbox", {name: "编辑者 " + name, exact: true}).check();
    await checkResponse(page, "/accounts/change", "batchShares", () => button(page, "保存共享").click());
}

async function shared(page) {
    await openHttp(page);
    const collection = (await overview(page)).collections.find(c => c.name === fixture && c.owner);
    assert.ok(collection, "Expected shared collection");
    const {requests} = await http(page, "collections/" + encodeURIComponent(collection.id) + "/tree");
    const request = requests.find(r => r.name === requestName);
    assert.ok(request, "Expected shared request");
    return {collection, request};
}

async function trash(page, name, action) {
    const modal = await openCollab(page, "trash");
    const row = modal.getByRole("row").filter({hasText: name});
    await checkResponse(page, collabPath, action, async () => {
        if (action === "restore") return button(row, /^恢\s*复$/).click();
        await button(row, "永久删除").click();
        await confirm(page.locator(".ant-popconfirm:visible"));
    });
}

async function cleanup(root, ids) {
    const snapshot = await tree(root);
    const ours = row => row.by === "root" && ids.includes(row.to);
    const changes = snapshot.shares.filter(s => ours(s) && ["http", "httpEditor"].includes(s.kind))
        .map(({kind, resourceId, to}) => ({kind, resourceId, to, delegate: null}));
    try {
        if (changes.length) await change(root, {action: "batchShares", changes});
    } finally {
        for (const grant of snapshot.grants.filter(g => ours(g) && g.feature === "http-client")) {
            await change(root, {action: "revoke", id: grant.id});
        }
    }
    const final = await tree(root);
    assert.equal(final.shares.length + final.grants.length, 0);
    assert.equal(final.users.length, ids.length + 1);
    for (const id of ids) {
        const user = final.users.find(u => u.id === id);
        assert.equal(user.parentId, "root");
        assert.deepEqual(user.features, []);
    }
    console.log("Temporary shares and grants removed. Three direct users retained.");
}

async function sendHealth(page, id) {
    const result = await http(page, "send", {id, method: "GET", url: origin + "/healthz", timeoutMs: 5000});
    assert.equal(result.status, 200);
    assert.equal(JSON.parse(result.body).result, "rust");
}

async function checkDescendantSharing(root, page, owner, users) {
    const name = owner.username + "-" + fixture;
    console.log("Checking descendant and peer sharing for", owner.username);
    const {id: collectionId} = await http(page, "collections", {name});
    const request = await http(page, "requests", {
        collectionId, name: name + "-health", method: "GET", url: origin + "/healthz", folderId: null
    });
    const diff = await api(page, collabPath, {action: "diff", collectionId});
    await api(page, collabPath, {action: "publish", collectionId, version: diff.version,
        keys: diff.changes.map(item => item.key), title: name});
    const resourceId = "c:" + collectionId;
    const {resources} = await api(page, collabPath, {action: "resources"});
    assert.ok(resources.some(item => item.id === resourceId && item.name === name));
    for (const peer of users.filter(user => user.id !== owner.id)) {
        const denied = await call(page, "/accounts/change", {action: "batchShares",
            changes: [{kind: "http", resourceId, to: peer.id, delegate: false}]});
        assert.equal(denied.success, false, "Peer sharing succeeded");
        assert.match(denied.message, /下级/);
    }

    const username = name + "-child";
    const password = randomUUID();
    const before = await tree(page);
    assert.equal(before.me, owner.id);
    assert.ok(!before.users.some(u => u.username === username));
    const created = await change(page, {action: "create", username, password});
    const child = created.users.find(u => u.username === username && u.parentId === owner.id);
    assert.ok(child && !before.users.some(u => u.id === child.id) && !users.some(u => u.id === child.id));
    const id = child.id;
    let recipient;
    try {
        await change(root, {action: "grant", feature: "http-client", to: id, delegate: false});
        await share(page, [username], name, false);
        const sent = (await tree(page)).shares.find(s => s.resourceId === resourceId && s.to === id);
        assert.ok(sent?.active && sent.by === owner.id && sent.kind === "http");
        recipient = await login(username, password);
        const collection = (await overview(recipient)).collections.find(c => c.owner === owner.id && c.name === name);
        assert.ok(collection, "Missing descendant share");
        const rows = await http(recipient, "collections/" + encodeURIComponent(collection.id) + "/tree");
        const received = rows.requests.find(r => r.name === request.name);
        assert.ok(received?.shared && !received.editor);
        await sendHealth(recipient, received.id);
    } finally {
        if (recipient) await recipient.close();
        // Only the newly created leaf account may be removed. The three owners stay under root.
        const current = await tree(page);
        assert.ok(current.users.some(u => u.id === id && u.username === username && u.parentId === owner.id));
        assert.ok(!current.users.some(u => u.parentId === id));
        await change(page, {action: "delete", id});
        const purged = await change(page, {action: "purge", id});
        assert.ok(!purged.users.some(u => u.id === id));
    }
}

async function collaboration(root, a, b, c) {
    console.log("Creating and publishing", fixture);
    const {id: collectionId} = await createCollection(root);
    const original = await http(root, "requests", {collectionId, name: requestName, folderId: null, method: "GET", url});
    const hidden = await hideDescription(root, original.id);
    await commit(root, "publish");
    assert.equal((await overview(root)).collections.find(item => item.id === collectionId).version, 1);
    await share(root, names.slice(0, 2), requestName, false);
    await share(root, [names[2]], fixture, true);
    const {request: ra, collection: ca} = await shared(a);
    const {request: rb, collection: cb} = await shared(b);
    const {request: rc, collection: cc} = await shared(c);
    assert.equal(ra.editor, false);
    assert.equal(rc.editor, true);
    console.log("Checking visibility, explicit empty override and reset");
    await overrideDescription(a, ra.id, ca, hidden);
    assert.equal((await get(root, original.id)).description, hidden);
    assert.equal((await get(b, rb.id)).description, "加密数据");
    console.log("Checking personal edits and access levels");
    await sendHealth(a, ra.id);
    await put(a, ra.id, {url: url + "/mine"});
    assert.equal((await get(a, ra.id)).url, url + "/mine");
    assert.equal((await get(b, rb.id)).url, url);
    assert.equal((await get(root, original.id)).url, url);
    for (const kind of ["folders", "requests"]) {
        const denied = await call(a, "/httpClient/" + kind, {collectionId: ca.id, name: "Denied", method: "GET"});
        assert.equal(denied.success, false, "Viewer created " + kind);
    }
    const example = await http(a, requestPath(ra.id) + "/cases", {name: fixture + "-example"});
    assert.ok(example.id);
    assert.ok((await http(c, "folders", {collectionId: cc.id, name: fixture + "-folder"})).id);
    await put(c, rc.id, {url: url + "/published", method: "PATCH"});
    console.log("Submitting, reviewing and publishing the editor's changes");
    await commit(c, "submit");
    assert.equal((await get(root, original.id)).method, "GET");
    await commit(root, "accept");
    assert.equal((await get(root, original.id)).method, "PATCH");
    const diff = () => api(b, collabPath, {action: "diff", collectionId: cb.id, owner: cb.owner});
    assert.equal((await diff()).updates.length, 0);
    await commit(root, "publish");
    assert.deepEqual((await diff()).updates.map(item => item.field).sort(), ["method", "url"]);
    assert.equal((await get(b, rb.id)).method, "GET");
    await commit(b, "update");
    const updated = await get(b, rb.id);
    assert.equal(updated.method, "PATCH");
    assert.equal(updated.url, url);
    assert.deepEqual((await diff()).updates.map(item => item.field), ["url"]);
    assert.equal((await get(a, ra.id)).url, url + "/mine");

    console.log("Checking removal, recovery, permanent deletion and address reuse");
    await put(root, original.id, {method: "POST"});
    await del(root, original.id);
    assert.equal((await call(b, "/httpClient/" + requestPath(rb.id))).success, false);
    const replacement = {collectionId, name: fixture + "-replacement", method: "DELETE", url: url + "/published"};
    const blocked = await call(root, "/httpClient/requests", replacement);
    assert.equal(blocked.success, false);
    assert.match(blocked.message, /下架/);
    const editorBlocked = await call(c, "/httpClient/requests", {...replacement, collectionId: cc.id});
    assert.equal(editorBlocked.success, false);
    assert.match(editorBlocked.message, /下架/);
    await trash(root, requestName, "restore");
    assert.equal((await get(root, original.id)).method, "POST");
    assert.equal((await get(b, rb.id)).method, "PATCH");
    assert.ok(!(await diff()).updates.some(item => item.field === "method"));
    await del(root, original.id);
    await trash(root, requestName, "purge");
    assert.ok(!(await overview(root)).trash.some(row => row.name === requestName));
    assert.ok((await http(root, "requests", replacement)).id);
}

try {
    const root = await login("root", password);
    const settings = await api(root, "/serverSettings");
    assert.ok(settings.desktop === false && settings.webEnabled, "Standalone Web required");
    let snapshot = await tree(root);
    assert.equal(snapshot.me, "root");
    assert.ok(snapshot.users.every(u => u.id === "root" || (names.includes(u.username) && u.parentId === "root")));
    assert.equal(snapshot.roles.length + snapshot.grants.length + snapshot.shares.length, 0, "Expected isolated test accounts");
    for (const username of names) {
        if (!snapshot.users.some(user => user.username === username)) {
            snapshot = await change(root, {action: "create", username, password: "test_user"});
        }
    }
    const users = names.map(name => snapshot.users.find(u => u.username === name));
    const pages = [];
    for (const user of users) {
        assert.equal(user.parentId, "root");
        assert.deepEqual(user.features, []);
        const page = await login(user.username, "test_user");
        assert.equal((await call(page, "/httpClient/collections")).code, 403);
        assert.equal(await page.getByRole("menuitem", {name: "HTTP 客户端"}).count(), 0);
        pages.push(page);
    }
    console.log("All three accounts initially denied");
    try {
        for (const user of users) {
            await change(root, {action: "grant", feature: "http-client", to: user.id, delegate: false});
        }
        await collaboration(root, ...pages);
        for (const [i, user] of users.entries()) {
            await checkDescendantSharing(root, pages[i], user, users);
        }
    } finally {
        await cleanup(root, users.map(user => user.id));
    }
    for (const page of pages) assert.equal((await call(page, "/httpClient/collections")).code, 403);
    console.log("HTTP collaboration Web test passed");
} finally {
    await browser.close();
}
