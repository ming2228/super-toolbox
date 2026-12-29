// Runs entirely inside QuickJS. Keep input, logs and the encoder out of globals.
(() => {
    const {parse, stringify} = JSON;
    const logs = Object.setPrototypeOf([], null);
    const slice = Function.call.bind(String.prototype.slice);
    // Slicing a surrogate pair must not invalidate the Rust log transport.
    const wellFormed = Function.call.bind(String.prototype.toWellFormed);
    function format(value) {
        if (typeof value === "string") return value;
        try { return stringify(value) ?? String(value); }
        catch { return String(value); }
    }
    globalThis.console = {};
    for (const level of ["log", "info", "debug", "warn", "error"]) {
        const prefix = level === "log" ? "" : "[" + level + "] ";
        console[level] = (...args) => {
            if (logs.length >= 100) return;
            const line = slice(prefix + args.map(format).join(" "), 0, 1000);
            if (logs.length < 100) logs[logs.length] = wellFormed(line);
        };
    }
    return (transform, source) => {
        const value = transform(parse(source));
        if (typeof value?.then === "function") throw Error("脚本需要同步返回 JSON，不支持 Promise");
        const result = stringify(value);
        if (result === undefined) throw Error("请用 return 返回可转换为 JSON 的值");
        if (result.length > 16 * 1024 * 1024) throw Error("脚本结果过大");
        return [result, logs];
    };
})()
