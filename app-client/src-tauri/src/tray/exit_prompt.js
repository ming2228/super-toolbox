(() => {
    if (location.href !== "about:blank" || window.top !== window) return;
    const choose = action => location.assign("__ACTION_PREFIX__" + action);
    document.addEventListener("DOMContentLoaded", () => {
        document.documentElement.lang = "zh-CN";
        document.title = "Super Toolbox";
        document.body.innerHTML = `
            <style>
                :root { color-scheme: light dark; font: 14px/1.6 system-ui, sans-serif; }
                body { margin: 0; padding: 22px 24px; }
                h1 { font-size: 18px; margin: 0 0 8px; }
                p { margin: 0 0 22px; }
                footer { display: flex; gap: 10px; }
                button { font: inherit; padding: 5px 16px; border: 0; border-radius: 7px; cursor: pointer; }
                button:hover { filter: brightness(.92); }
                button:focus-visible { outline-offset: 2px; }
                #background { background: #1766d3; color: white; }
                #quit { margin-left: auto; color: light-dark(#b72222, #ff9999); }
            </style>
            <main role="alertdialog" aria-labelledby="title" aria-describedby="description">
                <h1 id="title">退出 Super Toolbox？</h1>
                <p id="description">退出 App 会停止「项目运行」中的本机服务。选择「后台运行」可收起主窗口，让服务继续运行。</p>
                <footer>
                    <button id="background">后台运行</button>
                    <button id="cancel">取消</button>
                    <button id="quit">退出 App</button>
                </footer>
            </main>`;
        for (const button of document.querySelectorAll("button")) {
            button.addEventListener("click", () => choose(button.id));
        }
        document.getElementById("background").focus();
    }, { once: true });
    window.addEventListener("keydown", event => {
        if (event.key === "Escape" || ((event.metaKey || event.ctrlKey) && event.code === "KeyW")) {
            event.preventDefault();
            if (!event.repeat) choose("cancel");
        }
    });
})();
