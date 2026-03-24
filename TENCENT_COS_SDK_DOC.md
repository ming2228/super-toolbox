# 腾讯云 COS Node.js SDK 文档

基于 `cos-nodejs-sdk-v5` 类型定义生成。

## 安装

```bash
npm install cos-nodejs-sdk-v5
```

## 初始化

```typescript
import COS from 'cos-nodejs-sdk-v5';

const cos = new COS({
  SecretId: process.env.COS_SECRET_ID,
  SecretKey: process.env.COS_SECRET_KEY,
});
```

## 配置选项 (COSOptions)

| 参数 | 类型 | 说明 |
|------|------|------|
| `SecretId` | `string` | 固定密钥的 SecretId |
| `SecretKey` | `string` | 固定密钥的 SecretKey |
| `SecurityToken` | `string` | 临时密钥的 sessionToken |
| `FileParallelLimit` | `number` | 同一个实例下上传的文件并发数，默认值 3 |
| `ChunkParallelLimit` | `number` | 同一个上传文件的分块并发数，默认值 3 |
| `ChunkSize` | `number` | 分块上传时每片的字节数大小，默认值 1048576（1MB） |
| `SliceSize` | `number` | 批量上传时文件大小大于该数值将使用分块上传，默认值 1048576（1MB） |
| `Timeout` | `number` | 请求超时时间，单位 ms |
| `Protocol` | `string` | http 协议，枚举值 'http'、'https' |
| `Proxy` | `string` | 设置代理，格式如 http://127.0.0.1:8888 |

---

## 存储 (Bucket) 操作

### getService - 获取存储桶列表

```typescript
const result = await cos.getService();
// result.Buckets - 存储桶列表
```

### putBucket - 创建存储桶

```typescript
await cos.putBucket({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  ACL: 'private', // private | public-read | public-read-write
});
```

### headBucket - 检查存储桶是否存在

```typescript
await cos.headBucket({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
});
```

### getBucket - 获取对象列表

```typescript
const result = await cos.getBucket({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Prefix: 'images/',  // 前缀过滤
  Delimiter: '/',     // 分隔符
  MaxKeys: 100,       // 最大返回数量
});
// result.Contents - 对象列表
// result.IsTruncated - 是否被截断
// result.NextMarker - 下一页标记
```

### deleteBucket - 删除存储桶

```typescript
await cos.deleteBucket({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
});
```

### getBucketLocation - 获取存储桶地域

```typescript
const result = await cos.getBucketLocation({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
});
// result.LocationConstraint - 地域
```

---

## 对象 (Object) 操作

### putObject - 简单上传

上传对象至指定存储桶，支持 Buffer、String、Stream。

```typescript
const result = await cos.putObject({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
  Body: buffer,                    // Buffer | String | Stream
  ContentLength: buffer.length,    // 文件大小
  ContentType: 'image/jpeg',       // MIME 类型
  StorageClass: 'STANDARD',        // 存储类型
  onProgress: (progressData) => {
    console.log(`进度: ${(progressData.percent * 100).toFixed(2)}%`);
  },
});
// result.ETag - 对象的 ETag
// result.Location - 访问地址
```

### getObject - 下载对象

```typescript
const result = await cos.getObject({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
  Range: 'bytes=0-1023',  // 可选，指定下载范围
  onProgress: (progressData) => {
    console.log(`进度: ${(progressData.percent * 100).toFixed(2)}%`);
  },
});
// result.Body - 对象内容 (Buffer)
// result.ETag - 对象的 ETag
```

### headObject - 获取对象元数据

```typescript
const result = await cos.headObject({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
});
// result.ETag - 对象的 ETag
```

### deleteObject - 删除对象

```typescript
await cos.deleteObject({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
});
```

### deleteMultipleObject - 批量删除对象

```typescript
await cos.deleteMultipleObject({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Objects: [
    { Key: 'images/1.jpg' },
    { Key: 'images/2.jpg' },
  ],
  Quiet: false,  // true 则只返回失败的对象
});
```

### putObjectCopy - 复制对象

```typescript
await cos.putObjectCopy({
  Bucket: 'destbucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'copy/test.jpg',
  CopySource: 'sourcebucket-1250000000.cos.ap-guangzhou.myqcloud.com/source/test.jpg',
});
```

### appendObject - 追加上传

```typescript
await cos.appendObject({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'logs/app.log',
  Body: buffer,
  Position: 0,  // 追加位置，首次为 0
});
```

---

## 分块上传

### sliceUploadFile - 分片上传文件

适用于大文件上传，支持断点续传。

```typescript
const result = await cos.sliceUploadFile({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'videos/large.mp4',
  FilePath: '/path/to/local/file.mp4',  // 本地文件路径
  ChunkSize: 5 * 1024 * 1024,           // 分块大小，默认 1MB
  onProgress: (progressData) => {
    console.log(`进度: ${(progressData.percent * 100).toFixed(2)}%`);
  },
});
// result.ETag
// result.Location
```

### uploadFile - 高级上传

封装了简单上传和分片上传，自动根据文件大小选择上传方式。

```typescript
const result = await cos.uploadFile({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'files/document.pdf',
  FilePath: '/path/to/local/file.pdf',
  SliceSize: 5 * 1024 * 1024,  // 超过 5MB 使用分片上传
  onProgress: (progressData) => {
    console.log(`进度: ${(progressData.percent * 100).toFixed(2)}%`);
  },
});
```

### uploadFiles - 批量上传

```typescript
await cos.uploadFiles({
  files: [
    { Bucket, Region, Key: 'file1.txt', FilePath: '/path/to/file1.txt' },
    { Bucket, Region, Key: 'file2.txt', FilePath: '/path/to/file2.txt' },
  ],
  SliceSize: 1024 * 1024,
  onProgress: (progressData) => {
    console.log(`总进度: ${(progressData.percent * 100).toFixed(2)}%`);
  },
  onFileFinish: (err, data, options) => {
    console.log(`${options.Key} 上传${err ? '失败' : '成功'}`);
  },
});
```

### downloadFile - 分块下载

```typescript
await cos.downloadFile({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'videos/large.mp4',
  FilePath: '/path/to/local/file.mp4',
  ChunkSize: 1024 * 1024,  // 分块大小
  onProgress: (progressData) => {
    console.log(`进度: ${(progressData.percent * 100).toFixed(2)}%`);
  },
});
```

---

## 签名 URL

### getObjectUrl - 获取对象访问 URL

```typescript
// 回调方式
cos.getObjectUrl({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
  Sign: true,         // 是否计算签名
  Expires: 3600,      // 签名有效期，默认 900 秒
}, (err, data) => {
  console.log(data.Url);  // 带签名的访问 URL
});

// 同步方式（不带签名）
const url = cos.getObjectUrl({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
  Sign: false,
});
```

### getAuth - 获取签名

```typescript
const authorization = cos.getAuth({
  SecretId: 'xxx',
  SecretKey: 'xxx',
  Method: 'GET',
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
  Expires: 3600,
});
```

---

## 分块上传底层操作

### multipartInit - 初始化分块上传

```typescript
const result = await cos.multipartInit({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'videos/large.mp4',
});
// result.UploadId - 分块上传 ID
```

### multipartUpload - 上传分块

```typescript
await cos.multipartUpload({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'videos/large.mp4',
  UploadId: 'xxx',
  PartNumber: 1,
  Body: chunkBuffer,
});
```

### multipartListPart - 查询已上传的分块

```typescript
const result = await cos.multipartListPart({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'videos/large.mp4',
  UploadId: 'xxx',
});
// result.Part - 已上传的分块列表
```

### multipartComplete - 完成分块上传

```typescript
await cos.multipartComplete({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'videos/large.mp4',
  UploadId: 'xxx',
  Parts: [
    { PartNumber: 1, ETag: 'xxx' },
    { PartNumber: 2, ETag: 'xxx' },
  ],
});
```

### multipartAbort - 取消分块上传

```typescript
await cos.multipartAbort({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'videos/large.mp4',
  UploadId: 'xxx',
});
```

### multipartList - 查询分块上传任务

```typescript
const result = await cos.multipartList({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Prefix: 'videos/',
});
// result.Upload - 分块上传任务列表
```

---

## ACL 权限操作

### putBucketAcl / getBucketAcl - 存储桶 ACL

```typescript
// 设置存储桶 ACL
await cos.putBucketAcl({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  ACL: 'public-read',  // private | public-read | public-read-write
});

// 获取存储桶 ACL
const result = await cos.getBucketAcl({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
});
```

### putObjectAcl / getObjectAcl - 对象 ACL

```typescript
// 设置对象 ACL
await cos.putObjectAcl({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
  ACL: 'public-read',
});

// 获取对象 ACL
const result = await cos.getObjectAcl({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
});
```

---

## 跨域 (CORS) 设置

### putBucketCors - 设置跨域规则

```typescript
await cos.putBucketCors({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  CORSRules: [{
    AllowedOrigin: ['*'],
    AllowedMethod: ['GET', 'POST', 'PUT'],
    AllowedHeader: ['*'],
    ExposeHeader: ['ETag'],
    MaxAgeSeconds: 3600,
  }],
});
```

### getBucketCors / deleteBucketCors

```typescript
// 获取跨域规则
const result = await cos.getBucketCors({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
});

// 删除跨域规则
await cos.deleteBucketCors({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
});
```

---

## 标签操作

### putBucketTagging / getBucketTagging / deleteBucketTagging

```typescript
// 设置存储桶标签
await cos.putBucketTagging({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Tags: [
    { Key: 'env', Value: 'prod' },
    { Key: 'team', Value: 'backend' },
  ],
});

// 获取存储桶标签
const result = await cos.getBucketTagging({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
});

// 删除存储桶标签
await cos.deleteBucketTagging({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
});
```

### putObjectTagging / getObjectTagging / deleteObjectTagging

对象标签操作类似，增加 `Key` 参数指定对象。

---

## 生命周期管理

### putBucketLifecycle / getBucketLifecycle / deleteBucketLifecycle

```typescript
await cos.putBucketLifecycle({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Rules: [{
    ID: 'rule1',
    Status: 'Enabled',
    Filter: { Prefix: 'logs/' },
    Expiration: { Days: 30 },  // 30 天后过期
  }],
});
```

---

## 版本控制

### putBucketVersioning / getBucketVersioning

```typescript
// 启用版本控制
await cos.putBucketVersioning({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  VersioningConfiguration: { Status: 'Enabled' },
});

// 查询版本控制状态
const result = await cos.getBucketVersioning({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
});
```

### listObjectVersions - 查询对象版本列表

```typescript
const result = await cos.listObjectVersions({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Prefix: 'images/',
});
// result.Versions - 对象版本列表
// result.DeleteMarkers - 删除标记列表
```

---

## 归档恢复

### restoreObject - 恢复归档对象

```typescript
await cos.restoreObject({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'archive/data.zip',
  RestoreRequest: {
    Days: 7,  // 临时副本有效期
    CASJobParameters: {
      Tier: 'Expedited',  // Expedited | Standard | Bulk
    },
  },
});
```

---

## 其他操作

### selectObjectContent - 检索对象内容

对 CSV、JSON 文件进行 SQL 查询。

```typescript
const result = await cos.selectObjectContent({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'data.json',
  SelectType: 2,
  SelectRequest: {
    Expression: 'SELECT * FROM s3object s WHERE s.age > 20',
    ExpressionType: 'SQL',
    InputSerialization: { JSON: { Type: 'DOCUMENT' } },
    OutputSerialization: { JSON: {} },
  },
});
```

### optionsObject - CORS 预检

```typescript
const result = await cos.optionsObject({
  Bucket: 'examplebucket-1250000000',
  Region: 'ap-guangzhou',
  Key: 'images/test.jpg',
  Origin: 'https://example.com',
  AccessControlRequestMethod: 'GET',
});
```

---

## 任务管理

### getTaskList - 获取上传任务列表

```typescript
const tasks = cos.getTaskList();
// tasks - 任务列表，包含 id, state, percent 等
```

### pauseTask / restartTask / cancelTask

```typescript
cos.pauseTask(taskId);     // 暂停任务
cos.restartTask(taskId);   // 重启任务
cos.cancelTask(taskId);    // 取消任务
```

### isUploadRunning - 检查是否有未完成的任务

```typescript
const running = cos.isUploadRunning();
```

---

## 类型定义

### 常用类型

```typescript
// 存储类型
type StorageClass =
  | 'STANDARD'        // 标准存储
  | 'STANDARD_IA'     // 低频存储
  | 'ARCHIVE'         // 归档存储
  | 'DEEP_ARCHIVE'    // 深度归档存储
  | 'INTELLIGENT_TIERING';  // 智能分层存储

// ACL 权限
type BucketACL = 'private' | 'public-read' | 'public-read-write' | 'authenticated-read';
type ObjectACL = 'default' | 'private' | 'public-read' | 'authenticated-read' | 'bucket-owner-read' | 'bucket-owner-full-control';

// 进度信息
interface ProgressInfo {
  loaded: number;   // 已上传/下载的字节数
  total: number;    // 总字节数
  speed: number;    // 速度，单位 B/s
  percent: number;  // 进度百分比 0-1
}

// 对象信息
interface CosObject {
  Key: string;              // 对象键
  LastModified: string;     // 最后修改时间
  ETag: string;             // ETag
  Size: string;             // 大小
  StorageClass: StorageClass;  // 存储类型
  Owner: { ID: string };    // 所有者
}
```

---

## 参考链接

- [腾讯云 COS 文档](https://cloud.tencent.com/document/product/436)
- [Node.js SDK 文档](https://cloud.tencent.com/document/product/436/8629)
- [API 文档](https://cloud.tencent.com/document/product/436/10133)