import {FastifyInstance} from "fastify";
import COS from "cos-nodejs-sdk-v5";
import {Result} from "../entity/Result";

// COS 配置 - 建议通过环境变量配置
const cos = new COS({
	SecretId: process.env.COS_SECRET_ID || "",
	SecretKey: process.env.COS_SECRET_KEY || ""
});

// 默认存储桶配置
const DEFAULT_BUCKET = process.env.COS_BUCKET || "";
const DEFAULT_REGION = process.env.COS_REGION || "ap-guangzhou";

export async function tencentCosRoutes(fastify: FastifyInstance) {
	fastify.post("/getService", async (req, reply) => {
		const res = await cos.getService();
		console.log("请求结果", res);

		return reply.status(200).send(Result.ok(res));
	});

	// 上传文件（通过 Buffer）
	fastify.post("/upload", async (request, reply) => {
		const data = await request.file();
		if (!data) {
			return reply.status(400).send({success: false, error: "No file uploaded"});
		}

		const {filename, mimetype} = data;
		const buffer = await data.toBuffer();

		// 从 body 获取自定义配置，或使用默认值
		const body = request.body as Record<string, string> || {};
		const bucket = body.bucket || DEFAULT_BUCKET;
		const region = body.region || DEFAULT_REGION;
		const key = body.key || `uploads/${Date.now()}-${filename}`;

		if (!bucket) {
			return reply.status(400).send({success: false, error: "Bucket is required"});
		}

		try {
			const result = await cos.putObject({
				Bucket: bucket,
				Region: region,
				Key: key,
				Body: buffer,
				ContentLength: buffer.length,
				ContentType: mimetype
			});

			return {
				success: true,
				data: {
					key,
					location: result.Location,
					etag: result.ETag,
					url: `https://${result.Location}`
				}
			};
		} catch (err: any) {
			fastify.log.error(err);
			return reply.status(500).send({success: false, error: err.message || "Upload failed"});
		}
	});

	// 高级上传（支持进度回调）
	fastify.post("/upload-file", async (request, reply) => {
		const data = await request.file();
		if (!data) {
			return reply.status(400).send({success: false, error: "No file uploaded"});
		}

		const {filename, mimetype, file} = data;

		const body = request.body as Record<string, string> || {};
		const bucket = body.bucket || DEFAULT_BUCKET;
		const region = body.region || DEFAULT_REGION;
		const key = body.key || `uploads/${Date.now()}-${filename}`;

		if (!bucket) {
			return reply.status(400).send({success: false, error: "Bucket is required"});
		}

		// 将流转换为 Buffer
		const chunks: Buffer[] = [];
		for await (const chunk of file) {
			chunks.push(chunk);
		}
		const buffer = Buffer.concat(chunks);

		try {
			const result = await cos.putObject({
				Bucket: bucket,
				Region: region,
				Key: key,
				Body: buffer,
				ContentLength: buffer.length,
				ContentType: mimetype,
				onProgress: (progressData: { percent: number }) => {
					fastify.log.info(`Upload progress: ${(progressData.percent * 100).toFixed(2)}%`);
				}
			});

			return {
				success: true,
				data: {
					key,
					location: result.Location,
					etag: result.ETag,
					url: `https://${result.Location}`
				}
			};
		} catch (err: any) {
			fastify.log.error(err);
			return reply.status(500).send({success: false, error: err.message || "Upload failed"});
		}
	});

	// 获取文件列表
	fastify.get("/list", async (request, reply) => {
		const query = request.query as Record<string, string>;
		const bucket = query.bucket || DEFAULT_BUCKET;
		const region = query.region || DEFAULT_REGION;
		const prefix = query.prefix || "";
		const delimiter = query.delimiter || "/";

		if (!bucket) {
			return Result.errorMsg("Bucket is required");
		}

		try {
			const result = await cos.getBucket({
				Bucket: bucket,
				Region: region,
				Prefix: prefix,
				Delimiter: delimiter,
				MaxKeys: 100
			});

			return Result.ok(result);
		} catch (err: any) {
			fastify.log.error(err);
			return Result.error();
		}
	});

	// 删除文件
	fastify.delete("/delete", async (request, reply) => {
		const body = request.body as { bucket?: string; region?: string; key?: string };

		const bucket = body.bucket || DEFAULT_BUCKET;
		const region = body.region || DEFAULT_REGION;
		const key = body.key;

		if (!bucket || !key) {
			return reply.status(400).send({success: false, error: "Bucket and key are required"});
		}

		try {
			await cos.deleteObject({
				Bucket: bucket,
				Region: region,
				Key: key
			});

			return {success: true, message: "File deleted"};
		} catch (err: any) {
			fastify.log.error(err);
			return reply.status(500).send({success: false, error: err.message || "Delete failed"});
		}
	});

	fastify.post("/getBucketDomain", async (request, reply) => {
		const query = request.query as { bucket?: string; region?: string; key?: string; expires?: string };
		const bucket = query.bucket || DEFAULT_BUCKET;
		const region = query.region || DEFAULT_REGION;

		if (!bucket || !region) {
			return reply.status(400).send({success: false, error: "Bucket and region are required"});
		}

		try {
			return Result.ok(await cos.getBucketDomain({Bucket: bucket, Region: region}));
		} catch (err: any) {
			fastify.log.error(err);
			return Result.error();
		}
	});

	// 获取文件详情
	fastify.get("/headObject", async (request, reply) => {
		const query = request.query as { bucket?: string; region?: string; key?: string };
		const bucket = query.bucket || DEFAULT_BUCKET;
		const region = query.region || DEFAULT_REGION;
		const key = query.key;

		if (!bucket || !key) {
			return reply.status(400).send({success: false, error: "Bucket and key are required"});
		}

		try {
			const result = await cos.headObject({
				Bucket: bucket,
				Region: region,
				Key: key
			});

			return Result.ok({
				size: result.headers?.["content-length"] || result.ContentLength,
				contentType: result.headers?.["content-type"] || result.ContentType,
				lastModified: result.headers?.["last-modified"] || result.LastModified,
				etag: result.headers?.["etag"] || result.ETag,
				storageClass: result.headers?.["x-cos-storage-class"] || result.StorageClass || "STANDARD",
				metadata: result.headers || {}
			});
		} catch (err: any) {
			fastify.log.error(err);
			return Result.error();
		}
	});

	// 获取文件访问 URL
	fastify.post("/url", async (request, reply) => {
		if (!request.body || typeof request.body !== "object") {
			return Result.errorMsg("body are required");
		}

		try {
			return Result.ok(cos.getObjectUrl(request.body as COS.GetObjectUrlParams));
		} catch (err: any) {
			fastify.log.error(err);
			return Result.error();
		}
	});
}