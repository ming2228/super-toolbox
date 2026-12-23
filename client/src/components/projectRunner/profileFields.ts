import type {LogEncoding, Profile} from "../../http/projectRunner";

export const logEncodings = {
	auto: "自动",
	"utf-8": "UTF-8",
	gbk: "GBK",
	gb18030: "GB18030",
} satisfies Record<LogEncoding, string>;

export function logEncodingFields(profile?: Partial<Pick<Profile, "buildLogEncoding" | "runLogEncoding">>) {
	return {
		buildLogEncoding: profile?.buildLogEncoding ?? "auto",
		runLogEncoding: profile?.runLogEncoding ?? "auto",
	};
}

export const commandLineModes = {
	auto: "自动",
	none: "不缩短（直接传入类路径）",
	manifest: "JAR manifest",
	argfile: "@argfile（JDK 9 及以上）",
} satisfies Record<Profile["shortenCommandLine"], string>;

export type Variable = {saved?: boolean; name: string; value: string | null};

export function variables(values: Record<string, string | null>, missing: string[] = []): Variable[] {
	return [
		...Object.entries(values).map(([name, value]) => ({saved: true, name, value})),
		...missing.map(name => ({name, value: ""})),
	];
}

export function environment(rows: Variable[], label: string): Record<string, string | null> {
	const keys = new Set<string>();
	return Object.fromEntries(rows.map(({name, value}) => {
		const key = name.trim();
		if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(key)) throw new Error(label + "名称需以字母或下划线开头，只能包含字母、数字和下划线。");
		if (keys.has(key)) throw new Error(label + "名称重复，请检查。");
		keys.add(key);
		return [key, value];
	}));
}

export function copyName(name: string, names: string[]) {
	const used = new Set(names);
	const base = name + " - 副本";
	let candidate = base;
	for (let i = 2; used.has(candidate); ++i) candidate = base + " " + i;
	return candidate;
}

type MavenFields = {required: string[]; suggested?: string[]; optional: string[]};
export type BuildDraft = {required: Variable[]; suggested: Variable[]; optional: Variable[]; custom: Variable[]};

export function buildDraft({required, suggested = [], optional = []}: MavenFields, existing: Variable[] = []): BuildDraft {
	const detected = new Set<string>();
	const used = new Set<Variable>();
	const original = new Map(existing.map(row => [row.name, row]));
	function group(names: string[]) {
		const rows: Variable[] = [];
		for (const name of names) {
			if (detected.has(name)) continue;
			detected.add(name);
			const row = original.get(name) ?? {name, value: ""};
			used.add(row);
			rows.push(row);
		}
		return rows;
	}
	return {
		required: group(required),
		suggested: group(suggested),
		optional: group(optional),
		custom: existing.filter(row => !used.has(row)),
	};
}

export function refreshBuildDraft(fields: MavenFields, previous?: BuildDraft) {
	if (!previous) return buildDraft(fields);
	const {required, suggested, optional, custom} = previous;
	const filled = [...required, ...suggested, ...optional].filter(row => row.value !== "");
	return buildDraft(fields, [...custom, ...filled]);
}

export function buildEnvironment({required, suggested, optional, custom}: BuildDraft) {
	const missing = required.filter(row => row.value !== null && !row.value.trim());
	if (missing.length) throw new Error("请填写必填编译变量 " + missing.map(row => row.name).join("、"));
	const skippable = [...suggested, ...optional];
	const result = environment([...required, ...skippable, ...custom], "编译变量");
	for (const {name, value} of skippable) {
		if (value === "") delete result[name];
	}
	return result;
}
