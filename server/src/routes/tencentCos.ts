import {FastifyInstance} from "fastify";
import COS from "cos-nodejs-sdk-v5";
import {cosStaticSiteRoutes} from "./cosStaticSite.js";
import {Result} from "../entity/Result.js";
import {
	createCosAccount,
	deleteCosAccount,
	getCosAccountSecrets,
	listCosAccounts,
	updateCosAccount,
	type CosAccountInput,
	type CosCustomDomainMap
} from "../utils/cosAccountStore.js";
import {customDomainsToRules, getCosClient} from "../utils/cosClient.js";
import {
	buildConvertedObjectKey,
	buildUploadObjectKey,
	convertUploadImage,
	originalExtension
} from "../utils/convertUploadImage.js";
import {
	getImageConvertConfig,
	normalizeImageConvertConfig,
	saveImageConvertConfig
} from "../utils/imageConvertConfig.js";

function handleError(err: unknown) {
	const e = err as Error & {statusCode?: number; vaultLocked?: boolean};
	if (e.statusCode === 403 && e.vaultLocked) return Result.vaultLockedError(e.message);
	if (e.statusCode === 403) return Result.error(403, e.message);
	if (e.statusCode === 404) return Result.error(404, e.message);
	if (e.statusCode === 400) return Result.error(400, e.message);
	return Result.errorMsg(e.message || "操作失败");
}

function requireConnectionId(connectionId: unknown): string | Result<never> {
	if (!connectionId || typeof connectionId !== "string") {
		return Result.error(400, "connectionId is required");
	}
	return connectionId;
}

function resolveCos(connectionId: unknown, createClient = getCosClient): COS | Result<never> {
	const id = requireConnectionId(connectionId);
	if (id instanceof Result) {
		return id;
	}
	try {
		return createClient(id);
	} catch (e) {
		return handleError(e) as Result<never>;
	}
}

interface UploadParams {
	connectionId?: string;
	Prefix: string;
	Bucket: string;
	Region: string;
	renamePrefix?: string;
	urlConfig?: string;
	convert?: string;
	randomName?: string;
	overwrite?: string;
}

interface UploadFileItem {
	Body: Buffer;
	OriginalName: string;
	Key: string;
	Bucket: string;
	Region: string;
	ContentLength: number;
	ContentType: string;
	Headers?: Record<string, string>;
	ext?: string;
}

function headObject(cos: COS, params: COS.HeadObjectParams): Promise<Result<COS.HeadObjectResult>> {
	return new Promise((resolve) => {
		cos.headObject(params, (err, data) => {
			if (data) {
				return resolve(Result.ok(data));
			}

			resolve(Result.error(err?.statusCode ?? 500, err?.statusCode === 404 ? "对象不存在" : err?.statusCode === 403 ? "没有该对象读权限" : err?.message));
		});
	});
}

function getUrl(cos: COS, params: COS.GetObjectUrlParams) {
	return new Promise<Result<COS.GetObjectUrlResult>>(resolve => {
		cos.getObjectUrl(params, (err, data) => {
			if (data) {
				return resolve(Result.ok(data));
			}

			resolve(Result.error(err?.statusCode, err?.message));
		});
	});
}

type CustomGetObjectUrlParams = COS.GetBucketParams & {
	connectionId?: string;
	SearchKeyword?: string;
};

type getFilesGetDataResult = {success: true; data: COS.GetBucketResult} | {
	success: false;
	err: COS.CosError;
};

function getFiles(cos: COS, params: CustomGetObjectUrlParams) {
	params.MaxKeys = params.MaxKeys && params.MaxKeys > 0 ? params.MaxKeys : 100;

	return new Promise(async (resolve) => {
		function getData(tempParams: CustomGetObjectUrlParams) {
			return new Promise<getFilesGetDataResult>(childResolve => {
				cos.getBucket(tempParams, (err, data) => {
					if (data) {
						if (tempParams.SearchKeyword) {
							data.CommonPrefixes = data.CommonPrefixes.filter(item => item.Prefix.includes(tempParams.SearchKeyword as string));
							data.Contents = data.Contents.filter(item => (tempParams.Prefix ? item.Key.substring(tempParams.Prefix.length) : item.Key).includes(tempParams.SearchKeyword as string));
						}

						childResolve({
							success: true,
							data
						});
					} else {
						childResolve({
							err,
							success: false
						});
					}
				});
			});
		}

		const firstRes = await getData(params);

		if (firstRes.success) {
			let lastResData = firstRes.data;

			while (lastResData.IsTruncated === "true" && params.MaxKeys && firstRes.data.CommonPrefixes.length + firstRes.data.Contents.length < params.MaxKeys) {
				const tempRes = await getData({
					...params,
					Marker: lastResData.NextMarker
				});

				if (tempRes.success) {
					lastResData = tempRes.data;
					firstRes.data.CommonPrefixes = [...firstRes.data.CommonPrefixes, ...lastResData.CommonPrefixes];
					firstRes.data.Contents = [...firstRes.data.Contents, ...lastResData.Contents];
					firstRes.data.IsTruncated = lastResData.IsTruncated;
					firstRes.data.NextMarker = lastResData.NextMarker;
				} else {
					break;
				}
			}

			return resolve(Result.ok(firstRes.data));
		} else {
			resolve(Result.error(firstRes.err?.statusCode, firstRes.err?.message));
		}
	});
}

export async function tencentCosRoutes(fastify: FastifyInstance, options: {cosClient?: typeof getCosClient} = {}) {
	await fastify.register(cosStaticSiteRoutes, {prefix: "/staticSite"});
	fastify.get("/connections", async () => {
		try {
			return Result.ok(listCosAccounts());
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.post("/connections", async (request) => {
		try {
			return Result.ok(createCosAccount(request.body as CosAccountInput));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.put("/connections/:id", async (request) => {
		try {
			const {id} = request.params as {id: string};
			return Result.ok(updateCosAccount(id, request.body as CosAccountInput));
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.delete("/connections/:id", async (request) => {
		try {
			const {id} = request.params as {id: string};
			deleteCosAccount(id);
			return Result.ok(null);
		} catch (e) {
			return handleError(e);
		}
	});

	fastify.get("/imageConvertConfig", async () => {
		return Result.ok(getImageConvertConfig());
	});

	fastify.put("/imageConvertConfig", async (request) => {
		return Result.ok(saveImageConvertConfig(request.body));
	});

	fastify.post("/previewConvert", async (request, reply) => {
		let convertRaw = "";
		let fileBuf: Buffer | null = null;
		let filename = "";
		let mimetype = "";

		// @ts-ignore
		for await (const part of request.parts()) {
			if (part.type === "field" && part.fieldname === "convert") {
				convertRaw = part.value as string;
			} else if (part.type === "file") {
				fileBuf = await part.toBuffer() as Buffer;
				filename = part.filename as string;
				mimetype = part.mimetype as string;
			}
		}

		if (!fileBuf) {
			return Result.error(400, "未选择文件");
		}

		let convertCfg = normalizeImageConvertConfig(null);
		if (convertRaw) {
			try {
				convertCfg = normalizeImageConvertConfig(JSON.parse(convertRaw));
			} catch {
				convertCfg = normalizeImageConvertConfig(null);
			}
		}

		if (convertCfg.format === "none") {
			return Result.error(400, "当前为不转换，无需预览");
		}

		try {
			const converted = await convertUploadImage({
				body: fileBuf,
				mime: mimetype,
				originalName: filename,
				convert: convertCfg
			});
			if (converted.skipped) {
				return Result.error(400, "该文件不支持转换预览");
			}
			reply.type(converted.contentType);
			return reply.send(converted.body);
		} catch (err) {
			const message = err instanceof Error ? err.message : "转换失败";
			return Result.errorMsg(message.startsWith("转换失败") ? message : `转换失败：${message}`);
		}
	});

	fastify.post("/getService", async (request) => {
		const body = request.body as {connectionId?: string; Region?: string};
		const cos = resolveCos(body.connectionId);
		if (cos instanceof Result) {
			return cos;
		}

		return new Promise(resolve => {
			cos.getService({
				Region: body.Region || void 0
			} as COS.GetServiceParams, (err, data) => {
				if (data) {
					return resolve(Result.ok(data));
				}

				resolve(Result.error(err?.statusCode || 500, err?.message));
			});
		});
	});

	fastify.post("/upload", async (request) => {
		const commonParams = {} as UploadParams;
		const files: Array<UploadFileItem> = [];

		// @ts-ignore
		for await (const part of request.parts()) {
			if (part.type === "field") {
				(commonParams as unknown as Record<string, string>)[part.fieldname] = part.value as string;
			} else if (part.type === "file") {
				const buffer = await part.toBuffer() as Buffer;
				const fileItem = {
					Bucket: commonParams.Bucket,
					Region: commonParams.Region,
					Body: buffer,
					OriginalName: part.filename as string,
					ContentLength: buffer.length,
					ContentType: part.mimetype as string
				} as UploadFileItem;

				files.push(fileItem);
			}
		}

		let convertCfg = normalizeImageConvertConfig(null);
		if (commonParams.convert) {
			try {
				convertCfg = normalizeImageConvertConfig(JSON.parse(commonParams.convert));
			} catch {
				convertCfg = normalizeImageConvertConfig(null);
			}
		}

		const randomName = commonParams.randomName !== "false";
		const overwrite = commonParams.overwrite === "true";
		for (const fileItem of files) {
			try {
				const converted = await convertUploadImage({
					body: fileItem.Body,
					mime: fileItem.ContentType,
					originalName: fileItem.OriginalName,
					convert: convertCfg
				});
				const ext = converted.skipped ? originalExtension(fileItem.OriginalName) : converted.ext;
				if (!converted.skipped) {
					fileItem.Body = converted.body;
					fileItem.ContentType = converted.contentType;
					fileItem.ContentLength = converted.body.length;
				}
				fileItem.ext = ext;
				fileItem.Key = buildUploadObjectKey(commonParams.Prefix, commonParams.renamePrefix, fileItem.OriginalName, converted.skipped ? undefined : converted.ext, randomName);
			} catch (err) {
				const message = err instanceof Error ? err.message : "转换失败";
				return Result.errorMsg(message.startsWith("转换失败") ? message : `转换失败：${message}`);
			}
		}

		if (!randomName && new Set(files.map(file => file.Key)).size !== files.length) return Result.error(400, "本次上传存在同名文件，请分别上传并确认是否覆盖");
		const cos = resolveCos(commonParams.connectionId, options.cosClient);
		if (cos instanceof Result) {
			return cos;
		}

		for (const fileItem of files) {
			let queryObj = await headObject(cos, {
				Bucket: commonParams.Bucket,
				Region: commonParams.Region,
				Key: fileItem.Key
			});
			if (!randomName) {
				if (queryObj.getCode() === 200 && !overwrite) return Result.error(409, "目标目录中已存在同名文件", {conflict: {key: fileItem.Key, name: fileItem.OriginalName}});
				if (queryObj.getCode() !== 200 && queryObj.getCode() !== 404) return Result.error(queryObj.getCode(), queryObj.getMessage() || "检查同名文件失败");
				if (!overwrite) fileItem.Headers = {"x-cos-forbid-overwrite": "true"};
				continue;
			}
			while (queryObj.getCode() === 200) {
				fileItem.Key = buildConvertedObjectKey(commonParams.Prefix, commonParams.renamePrefix, fileItem.ext ?? originalExtension(fileItem.OriginalName));
				queryObj = await headObject(cos, {
					Bucket: commonParams.Bucket,
					Region: commonParams.Region,
					Key: fileItem.Key
				});
			}
		}

		commonParams.Prefix = commonParams.Prefix === "string" ? commonParams.Prefix : "";
		let urlConfig: COS.GetObjectUrlParams | null = null;

		try {
			urlConfig = commonParams.urlConfig ? JSON.parse(commonParams.urlConfig as string) : null;
			urlConfig = urlConfig && typeof urlConfig === "object" ? urlConfig : null;
		} catch (err) {
		}

		for (const field of ["Bucket", "Region"] as Array<keyof UploadParams>) {
			if (!commonParams[field] || typeof commonParams[field] !== "string") {
				return Result.errorMsg(`${field} are required`);
			}
		}

		return new Promise((resolve) => {
			cos.uploadFiles({
				files: files as unknown as Array<COS.UploadFileItemParams>,
				SliceSize: 1024 * 1024 * 10
			}, async (err, data) => {
				if (!randomName && !overwrite) {
					const conflict = data?.files?.find(file => file.error && "statusCode" in file.error && file.error.statusCode === 409);
					if (conflict || err?.statusCode === 409) {
						const file = conflict?.options ?? files[0];
						return resolve(Result.error(409, "目标目录中已存在同名文件", {conflict: {key: file.Key, name: files.find(item => item.Key === file.Key)?.OriginalName ?? file.Key}}));
					}
				}
				if (data) {
					const newFiles = [];

					for (const fileInfo of data.files) {
						const fileItem = {
							...fileInfo,
							data: fileInfo.data ? {
								...fileInfo.data
							} : null
						};
						newFiles.push(fileItem);
						let url = "";

						if (fileItem.data) {
							if (urlConfig) {
								const getUrlRes = await getUrl(cos, {
									...urlConfig,
									Bucket: commonParams.Bucket,
									Region: commonParams.Region,
									Key: fileInfo.options.Key,
									Method: "GET"
								});
								url = getUrlRes.getCode() === 200 ? getUrlRes.getResult()?.Url || "" : "";
							}

							(fileItem.data as Record<string, unknown>).url = url ? url : `https://${fileInfo.data.Location}`;
						}
					}

					return resolve(Result.ok({
						...data,
						files: newFiles
					}));
				}

				resolve(Result.errorMsg(err?.message));
			});
		});
	});

	fastify.post("/list", async (request) => {
		const body = request.body as CustomGetObjectUrlParams;
		const cos = resolveCos(body.connectionId);
		if (cos instanceof Result) {
			return cos;
		}
		return getFiles(cos, body);
	});

	fastify.post("/delete", async (request) => {
		const body = request.body as COS.DeleteObjectParams & {connectionId?: string};
		const cos = resolveCos(body.connectionId);
		if (cos instanceof Result) {
			return cos;
		}

		return new Promise(resolve => {
			cos.deleteObject(body, (err, data) => {
				if (data) {
					return resolve(Result.ok(data));
				}

				resolve(Result.error(err?.statusCode || 500, err?.message));
			});
		});
	});

	fastify.post("/getBucketDomain", async (request) => {
		const body = request.body as COS.GetBucketDomainParams & {connectionId?: string};
		const connectionId = requireConnectionId(body.connectionId);
		if (connectionId instanceof Result) {
			return connectionId;
		}

		const cos = resolveCos(connectionId);
		if (cos instanceof Result) {
			return cos;
		}

		let customCdnDomains: COS.DomainRule[] = [];
		try {
			const {customDomain} = getCosAccountSecrets(connectionId);
			customCdnDomains = customDomainsToRules(customDomain, body.Bucket);
		} catch (e) {
			return handleError(e);
		}

		return new Promise(resolve => {
			cos.getBucketDomain(body, (err, data) => {
				if (data) {
					data.DomainRule = [...data.DomainRule, ...customCdnDomains.map(item => ({...item}))];
					return resolve(Result.ok(data));
				} else if (customCdnDomains.length) {
					return resolve(Result.ok({
						DomainRule: customCdnDomains.map(item => ({...item}))
					}));
				}

				resolve(Result.error(err?.statusCode, err?.message));
			});
		});
	});

	fastify.post("/url", async (request) => {
		const body = request.body as COS.GetObjectUrlParams & {connectionId?: string};
		const cos = resolveCos(body.connectionId);
		if (cos instanceof Result) {
			return cos;
		}
		return getUrl(cos, body);
	});

	fastify.post("/createFolder", async (request) => {
		const body = request.body as {connectionId?: string; Bucket: string; Region: string; Key: string};
		const cos = resolveCos(body.connectionId);
		if (cos instanceof Result) {
			return cos;
		}

		const {Bucket, Region, Key} = body;

		if (!Bucket || !Region || !Key) {
			return Result.errorMsg("Bucket, Region, Key are required");
		}

		const folderKey = Key.endsWith("/") ? Key : Key + "/";

		return new Promise(resolve => {
			cos.putObject({
				Bucket,
				Region,
				Key: folderKey,
				Body: "",
				ContentLength: 0
			}, (err, data) => {
				if (data) {
					return resolve(Result.ok({
						...data,
						Key: folderKey
					}));
				}

				resolve(Result.error(err?.statusCode || 500, err?.message));
			});
		});
	});
}
