import {FastifyInstance} from "fastify";
import COS, {DomainRule} from "cos-nodejs-sdk-v5";
import {Result} from "../entity/Result";
import {utils} from "../utils";

// COS 配置 - 建议通过环境变量配置
const cos = new COS({
  SecretId: process.env.COS_SECRET_ID || "",
  SecretKey: process.env.COS_SECRET_KEY || ""
});

interface CustomCdnDomain {
  [key: string]: Array<string>;
}

/**
 * 自定义CND域名
 */
const CUSTOM_CDN_DOMAINS_MAP = ((): Readonly<Record<string, COS.DomainRule[]>> => {
  try {
    const obj = (process.env.COS_CDN_DOMAINS ? JSON.parse(process.env.COS_CDN_DOMAINS) : {}) as CustomCdnDomain;

    if (obj && typeof obj === "object") {
      return Object.freeze(Object.keys(obj).reduce((r, key) => {
        r[key] = obj[key].map(item => ({Status: "ENABLED", Name: item, Type: "REST"}));
        return r;
      }, {} as Record<string, COS.DomainRule[]>));
    }
  } catch (e) {
  }

  return Object.freeze({});
})();

interface UploadParams {
  Prefix: string;
  Bucket: string;
  Region: string;
  // 命名前缀
  renamePrefix?: string;
  /**
   * 生成url配置
   */
  urlConfig?: string;
}

interface UploadFileItem {
  Body: Buffer;
  OriginalName: string;
  Key: string;
  Bucket: string;
  Region: string;
  ContentLength: number;
  ContentType: string;
}

/**
 * 获取文件详情
 * @param params
 */
function headObject(params: COS.HeadObjectParams): Promise<Result<COS.HeadObjectResult>> {
  return new Promise((resolve) => {
    cos.headObject(params, (err, data) => {
      if (data) {
        return resolve(Result.ok(data));
      }

      resolve(Result.errorMsg(err?.statusCode === 404 ? "对象不存在" : err?.statusCode === 413 ? "没有该对象读权限" : void 0));
    });
  });
}

/**
 * 获取文件访问 URL
 * @param params
 */
function getUrl(params: COS.GetObjectUrlParams) {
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
  SearchKeyword?: string;
};

type getFilesGetDataResult = { success: true; data: COS.GetBucketResult; } | {
  success: false;
  err: COS.CosError;
};

/**
 * 获取文件列表
 * @param params
 */
function getFiles(params: CustomGetObjectUrlParams) {
  // 默认100
  params.MaxKeys = params.MaxKeys && params.MaxKeys > 0 ? params.MaxKeys : 100;

  return new Promise(async (resolve) => {
    // 获取数据并过滤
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

export async function tencentCosRoutes(fastify: FastifyInstance) {
  fastify.post("/getService", async (req, reply) => {
    return new Promise(resolve => {
      cos.getService({
        Region: process.env.COS_REGION || void 0
      } as COS.GetServiceParams, (err, data) => {
        if (data) {
          return resolve(Result.ok(data));
        }

        resolve(Result.error(err?.statusCode || 500, err?.message));
      });
    });
  });

  // 上传文件（通过 Buffer）
  fastify.post("/upload", async (request, reply) => {
    const commonParams = {} as UploadParams;
    const files: Array<UploadFileItem> = [];

    // @ts-ignore
    for await (const part of request.parts()) {
      // 普通表单字段
      if (part.type === "field") {
        commonParams[part.fieldname as keyof UploadParams] = part.value;
      } else if (part.type === "file") {
        // 必须在循环内立即消费文件流
        const buffer = await part.toBuffer() as Buffer;
        const fileItem = {
          Bucket: commonParams.Bucket,
          Region: commonParams.Region,
          Body: buffer,
          OriginalName: part.filename as string,
          ContentLength: buffer.length,
          ContentType: part.mimetype as string
        } as UploadFileItem;
        const fileNameSplit = fileItem.OriginalName.split(".");
        fileItem.Key = commonParams.Prefix + utils.randomFileName(commonParams.renamePrefix) + "." + fileNameSplit[fileNameSplit.length - 1];

        let queryObj = await headObject({
          Bucket: commonParams.Bucket,
          Region: commonParams.Region,
          Key: fileItem.Key
        });
        // 对象存在，重命名
        while (queryObj.getCode() === 200) {
          fileItem.Key = commonParams.Prefix + utils.randomFileName(commonParams.renamePrefix) + "." + fileNameSplit[fileNameSplit.length - 1];
          queryObj = await headObject({
            Bucket: commonParams.Bucket,
            Region: commonParams.Region,
            Key: fileItem.Key
          });
        }
        files.push(fileItem);
      }
    }

    console.log("commonParams.urlConfig", typeof commonParams.urlConfig, commonParams.urlConfig);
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
        // 5 MB分快传
        SliceSize: 1024 * 1024 * 10
      }, async (err, data) => {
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

            // 添加完整URL
            if (fileItem.data) {
              if (urlConfig) {
                const getUrlRes = await getUrl({
                  ...urlConfig,
                  Bucket: commonParams.Bucket,
                  Region: commonParams.Region,
                  Key: fileInfo.options.Key,
                  Method: "GET"
                });
                url = getUrlRes.getCode() === 200 ? getUrlRes.getResult()?.Url || "" : "";
              }

              (fileItem.data as Record<string, any>).url = url ? url : `https://${fileInfo.data.Location}`;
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

  // 获取文件列表
  fastify.post("/list", async (request, reply) => {
    return getFiles(request.body as CustomGetObjectUrlParams);
  });

  // 删除文件
  fastify.post("/delete", async (request, reply) => {
    return new Promise(resolve => {
      cos.deleteObject(request.body as COS.DeleteObjectParams, (err, data) => {
        if (data) {
          return resolve(Result.ok(data));
        }

        resolve(Result.error(err?.statusCode || 500, err?.message));
      });
    });
  });

  fastify.post("/getBucketDomain", async (request, reply) => {
    return new Promise(resolve => {
      const params = request.body as COS.GetBucketDomainParams;
      cos.getBucketDomain(params, (err, data) => {
        const customCdnDomains = Array.isArray(CUSTOM_CDN_DOMAINS_MAP[params.Bucket]) ? CUSTOM_CDN_DOMAINS_MAP[params.Bucket] : [];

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

  // 获取文件访问 URL
  fastify.post("/url", async (request, reply) => {
    return getUrl(request.body as COS.GetObjectUrlParams);
  });

  // 创建文件夹
  fastify.post("/createFolder", async (request, reply) => {
    const {Bucket, Region, Key} = request.body as { Bucket: string; Region: string; Key: string };

    if (!Bucket || !Region || !Key) {
      return Result.errorMsg("Bucket, Region, Key are required");
    }

    // 确保以 / 结尾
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