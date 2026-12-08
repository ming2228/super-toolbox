const {contextBridge} = require("electron");

contextBridge.exposeInMainWorld("nodeToolsDesktop", true);
