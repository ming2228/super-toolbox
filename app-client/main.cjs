const {app, BrowserWindow, dialog, session, shell, utilityProcess} = require("electron");
const {randomBytes} = require("node:crypto");
const {mkdirSync} = require("node:fs");
const path = require("node:path");

const token = randomBytes(32).toString("hex");
const port = Number(process.env.NODE_TOOLS_DESKTOP_PORT ?? 31987);
const origin = `http://127.0.0.1:${port}`;
const preload = path.join(__dirname, "preload.cjs");

let service;
let window;
let stopping = false;
let pendingWindow = false;

app.setName("Node Tools");

function showStartupError(error) {
	dialog.showErrorBox("Node Tools 启动失败", error.message);
	app.quit();
}

function startLocalService() {
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error("NODE_TOOLS_DESKTOP_PORT 必须是有效端口");
	}
	const dataDir = path.join(app.getPath("userData"), "data");
	mkdirSync(dataDir, {recursive: true});
	return new Promise((resolve, reject) => {
		const child = utilityProcess.fork(path.join(__dirname, "server.cjs"), [], {
			cwd: dataDir,
			env: {
				...process.env,
				NODE_ENV: "production",
				PORT: String(port),
				SQLITE_DIR: path.join(dataDir, "sqlite"),
				CONFIG_STORE_DIR: dataDir,
				NODE_TOOLS_HTTP_TRUSTED_PROXIES: "",
				NODE_TOOLS_DESKTOP_TOKEN: token
			},
			serviceName: "Node Tools Local Service"
		});
		service = child;
		let ready = false;
		const timeout = setTimeout(() => {
			reject(new Error("本机服务启动超时"));
			child.kill();
		}, 30_000);
		child.once("message", (message) => {
			clearTimeout(timeout);
			if (message?.type === "ready") {
				ready = true;
				resolve();
			} else {
				reject(new Error(message?.message || "本机服务启动失败"));
			}
		});
		child.once("exit", (code) => {
			clearTimeout(timeout);
			service = undefined;
			if (stopping) return;
			const error = new Error(`本机服务已退出（${code}）`);
			if (ready) showStartupError(error);
			else reject(error);
		});
	});
}

function isAppUrl(url) {
	return URL.canParse(url) && new URL(url).origin === origin;
}

function openExternal(url) {
	if (URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol)) {
		void shell.openExternal(url).catch(console.error);
	}
}

function appSession() {
	const desktopSession = session.fromPartition("persist:node-tools");
	desktopSession.webRequest.onBeforeSendHeaders({urls: [`${origin}/*`]}, ({url, requestHeaders}, callback) => {
		if (isAppUrl(url)) requestHeaders["X-Node-Tools-Desktop"] = token;
		callback({requestHeaders});
	});
	return desktopSession;
}

function openWindow() {
	if (window) {
		if (window.isMinimized()) window.restore();
		window.focus();
		return;
	}
	const webPreferences = {
		session: appSession(),
		preload,
		contextIsolation: true,
		nodeIntegration: false,
		sandbox: true
	};
	const mainWindow = new BrowserWindow({width: 1440, height: 950, show: false, webPreferences});
	window = mainWindow;
	mainWindow.once("ready-to-show", () => mainWindow.show());
	mainWindow.once("closed", () => { window = undefined; });
	mainWindow.webContents.on("will-navigate", (event, url) => {
		const destination = event.url ?? url;
		if (!isAppUrl(destination)) {
			event.preventDefault();
			openExternal(destination);
		}
	});
	mainWindow.webContents.on("will-redirect", (event, url) => {
		if (!isAppUrl(event.url ?? url)) event.preventDefault();
	});
	mainWindow.webContents.setWindowOpenHandler(({url}) => {
		if (isAppUrl(url)) return {action: "allow", overrideBrowserWindowOptions: {webPreferences}};
		openExternal(url);
		return {action: "deny"};
	});
	void mainWindow.loadURL(origin).catch(showStartupError);
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on("second-instance", () => { if (!pendingWindow && service) openWindow(); });
	app.on("activate", () => { if (!pendingWindow && service) openWindow(); });
	app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
	app.on("before-quit", event => {
		if (!service) return;
		event.preventDefault();
		if (stopping) return;
		stopping = true;
		const child = service;
		const timeout = setTimeout(() => child.kill(), 2500);
		child.once("exit", () => {
			clearTimeout(timeout);
			app.quit();
		});
		child.postMessage("shutdown");
	});

	pendingWindow = true;
	app.whenReady().then(async () => {
		await startLocalService();
		pendingWindow = false;
		openWindow();
	}).catch(showStartupError);
}
