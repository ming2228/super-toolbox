// Injected only into the desktop main frame. Plain browser tabs keep their shortcuts.
(() => {
    if (!window.superToolboxDesktop || window.top !== window) return;
    const mac = navigator.platform.startsWith("Mac");
    window.addEventListener("keydown", event => {
        if (event.altKey || event.isComposing || (mac
            ? !event.metaKey || event.ctrlKey
            : !event.ctrlKey || event.metaKey)) return;
        const key = event.key.toLowerCase();
        if (key !== "w" && key !== "t" && key !== "n") return;
        event.preventDefault();
        event.stopImmediatePropagation();
        // The native navigation handler consumes this request before any page loads.
        if (key === "w" && !event.repeat) location.assign("/__desktop/hide-main");
    }, true);
})();
