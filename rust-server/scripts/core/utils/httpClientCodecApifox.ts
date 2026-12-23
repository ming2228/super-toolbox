import {parse as yamlParse} from "yaml";
import {openapiEncode, parseOpenApiOrSwagger} from "./httpClientCodecOpenapi.js";
import type {
	PortableBundle,
	PortableCollection,
	PortableEnvironment,
	PortableVar
} from "./httpClientPortable.js";
import {httpIoError} from "../../storage/native.js";

const APIFOX_ENV_SUFFIX = ".apifox-environment.json";

function safeFilePart(name: string): string {
	return name.replace(/[\\/:*?"<>|]/g, "_");
}

function isApifoxEnvironmentFile(filename: string): boolean {
	return filename.endsWith(APIFOX_ENV_SUFFIX) || filename.includes("apifox-environment");
}

function parseDocText(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		try {
			return yamlParse(text);
		} catch {
			throw httpIoError(400, "不是 Apifox 格式");
		}
	}
}

function varsToApifox(variables: PortableVar[]): {key: string; value: string; type: string}[] {
	return variables.map((v) => ({
		key: v.key,
		value: v.value,
		type: v.isSecret ? "secret" : "default"
	}));
}

function apifoxToVars(
	variables: {key?: string; value?: string; type?: string}[] | undefined
): PortableVar[] {
	return (variables ?? []).map((v) => ({
		key: String(v.key ?? ""),
		value: String(v.value ?? ""),
		isSecret: v.type === "secret"
	}));
}

function environmentToApifox(env: PortableEnvironment): {name: string; variables: ReturnType<typeof varsToApifox>} {
	return {
		name: env.name,
		variables: varsToApifox(env.variables)
	};
}

function apifoxToEnvironment(json: {
	name?: string;
	variables?: {key?: string; value?: string; type?: string}[];
}): PortableEnvironment {
	return {
		name: String(json.name ?? "").trim() || "imported",
		variables: apifoxToVars(json.variables)
	};
}

export function apifoxEncode(bundle: PortableBundle): {name: string; text: string}[] {
	const files: {name: string; text: string}[] = [];
	const openapiFiles = openapiEncode(
		{collections: bundle.collections, environments: []},
		{folderExt: "x-apifox-folder"}
	);
	for (let i = 0; i < bundle.collections.length; i++) {
		const col = bundle.collections[i]!;
		const encoded = openapiFiles[i]!;
		files.push({
			name: `${safeFilePart(col.name)}.apifox.json`,
			text: encoded.text
		});
	}
	for (const env of bundle.environments) {
		files.push({
			name: `${safeFilePart(env.name)}${APIFOX_ENV_SUFFIX}`,
			text: JSON.stringify(environmentToApifox(env), null, 2)
		});
	}
	return files;
}

export function apifoxDecode(files: {filename: string; text: string}[]): PortableBundle {
	const collections: PortableCollection[] = [];
	const environments: PortableEnvironment[] = [];
	for (const file of files) {
		if (isApifoxEnvironmentFile(file.filename)) {
			const json = parseDocText(file.text) as {
				name?: string;
				variables?: {key?: string; value?: string; type?: string}[];
			};
			environments.push(apifoxToEnvironment(json));
			continue;
		}
		const doc = parseDocText(file.text);
		if (!doc || typeof doc !== "object" || !("paths" in doc) || (doc as {paths?: unknown}).paths == null) {
			throw httpIoError(400, "不是 Apifox 格式");
		}
		collections.push(parseOpenApiOrSwagger(doc, {preferApifoxFolder: true}));
	}
	if (!collections.length && !environments.length) {
		throw httpIoError(400, "不是 Apifox 格式");
	}
	return {collections, environments};
}
