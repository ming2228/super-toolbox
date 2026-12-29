import {analyzeHttpScript, type ScriptAnalysis} from "./httpScript.ts";
import {serve} from "./runtime.ts";

// Keep the cache private to this short-lived worker. Never retain large drafts.
const recent = new Map<string, ScriptAnalysis>();
serve<string>(async code => {
	const hit = recent.get(code);
	if (hit) return hit;
	const analysis = analyzeHttpScript(code);
	if (code.length <= 64 * 1024) {
		if (recent.size >= 8) recent.delete(recent.keys().next().value!);
		recent.set(code, analysis);
	}
	return analysis;
});
