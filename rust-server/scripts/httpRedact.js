import {interpolateTemplates} from "../../server/src/utils/httpClientVars.ts";

// Collect variants before scripts run and after pre-ops change variables. Never
// mutate live responses used by assertions, extracts, or the cookie jar.
export function resultRedactor(values = []) {
    const patterns = new Set();
    function add(value) {
        if (typeof value !== "string" || !value || patterns.has(value)) return;
        patterns.add(value);
        patterns.add(JSON.stringify(value).slice(1,-1));
        // Replace unpaired surrogates as they cannot be percent encoded.
        const safe = value.replace(/[\uD800-\uDFFF]/gu,"\uFFFD");
        patterns.add(encodeURI(safe));
        const uri = encodeURIComponent(safe);
        patterns.add(uri);
        patterns.add(uri.replace(/%20/g,"+").replace(/[!'()~]/g,
            ch => "%" + ch.charCodeAt(0).toString(16).toUpperCase()));
    }
    for (const value of values) add(value);
    const templates = values.filter(v => typeof v === "string" && v.includes("{{"));
    function expand(vars) {
        for (const template of templates) {
            try { add(interpolateTemplates(template,vars)); }
            catch { /* An unused template may refer to a different environment. */ }
        }
    }
    function redact(value) {
        if (!patterns.size) return value;
        const ordered = [...patterns].sort((a,b) => b.length-a.length);
        function text(s) {
            for (const p of ordered) s = s.replaceAll(p,"[REDACTED]");
            return s;
        }
        function visit(v, headers = false) {
            if (typeof v === "string") return text(v);
            if (Array.isArray(v)) return v.map(item => visit(item));
            if (!v || typeof v !== "object") return v;
            return Object.fromEntries(Object.entries(v).map(([key,item]) =>
                [headers ? text(key) : key, visit(item,key === "headers")]));
        }
        return visit(value);
    }
    return {expand,redact};
}
