# Redis 管理功能 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 node-tools 中新增 Redis 管理页，支持多连接加密持久化、五种数据类型 CRUD、SCAN 分页浏览与多视图格式化展示。

**Architecture:** 方案 2 — `configStore` 负责 AES-256-GCM 加密读写 `server/data/configs.json`；`redisService` 用 ioredis 管理连接池与 Redis 操作；`redis.ts` 路由层做校验并返回 `Result<T>`；`RedisPage` 三栏 UI 对接 `/redis` API。

**Tech Stack:** Fastify 5, ioredis, Node.js crypto (scrypt + AES-256-GCM), React 19, Ant Design 6, Axios, TypeScript

**Spec:** `docs/superpowers/specs/2026-05-23-redis-management-design.md`

---

## File Structure

| 文件 | 职责 |
|------|------|
| `server/src/utils/cryptoHelper.ts` | scrypt 密钥派生、AES-256-GCM 加解密 |
| `server/src/utils/configStore.ts` | configs.json 读写、主密码、解锁 token、Redis 连接 CRUD |
| `server/src/utils/redisService.ts` | ioredis 连接池、SCAN、五种类型 CRUD |
| `server/src/routes/redis.ts` | `/redis` HTTP 路由 |
| `server/src/types/config.d.ts` | 服务端配置类型 |
| `server/tests/configStore.test.ts` | configStore 单元测试（node:test） |
| `client/src/types/Redis.d.ts` | 前端 Redis 类型 |
| `client/src/http/redis.ts` | Redis API 封装（含 unlock token 头） |
| `client/src/pages/RedisPage.tsx` | Redis 管理 UI |
| `client/src/components/redis/StringEditor.tsx` | String 多视图编辑器 |
| `client/src/components/redis/HashEditor.tsx` | Hash 表格编辑器 |
| `client/src/components/redis/ListEditor.tsx` | List 行编辑器 |
| `client/src/components/redis/SetEditor.tsx` | Set Tag 编辑器 |
| `client/src/components/redis/ZSetEditor.tsx` | ZSet 表格编辑器 |
| `client/src/utils/redisFormat.ts` | JSON 美化/压缩/Hex 工具函数 |

**修改：** `package.json`, `.env.example`, `.gitignore`, `server/src/index.ts`, `client/src/main.tsx`, `client/src/pages/HomePage.tsx`, `client/src/http/index.ts`

**运行时生成（不提交）：** `server/data/configs.json`

---

### Task 1: 项目脚手架与依赖

**Files:**
- Modify: `package.json`
- Modify: `.env.example`
- Modify: `.gitignore`

- [ ] **Step 1: 安装 ioredis**

Run:
```bash
cd /Users/b27/work/myProjects/node-tools
npm install ioredis
```

Expected: `package.json` dependencies 新增 `"ioredis": "^5.x"`

- [ ] **Step 2: 添加 test 脚本**

Modify `package.json` scripts 追加：
```json
"test": "node --import tsx --test server/tests/**/*.test.ts"
```

- [ ] **Step 3: 更新 .env.example**

在文件末尾追加：
```env
# 配置加密主密钥（32+ 字符随机串，用于 configs.json 加密）
CONFIG_ENCRYPTION_KEY=
```

- [ ] **Step 4: 更新 .gitignore**

追加一行：
```
server/data/
```

- [ ] **Step 5: Commit**

```bash
git add package.json package-lock.json .env.example .gitignore
git commit -m "chore: add ioredis and redis config scaffolding"
```

---

### Task 2: cryptoHelper 加解密工具

**Files:**
- Create: `server/src/utils/cryptoHelper.ts`
- Create: `server/tests/cryptoHelper.test.ts`

- [ ] **Step 1: Write the failing test**

Create `server/tests/cryptoHelper.test.ts`:
```typescript
import {describe, it} from "node:test";
import assert from "node:assert/strict";
import {decryptText, deriveKey, encryptText} from "../src/utils/cryptoHelper.js";

describe("cryptoHelper", () => {
  it("encrypts and decrypts round-trip", () => {
    process.env.CONFIG_ENCRYPTION_KEY = "test-env-key-at-least-32-characters-long";
    const plain = "my-redis-password";
    const enc = encryptText(plain, "");
    assert.notEqual(enc, plain);
    assert.equal(decryptText(enc, ""), plain);
  });

  it("different master password produces different ciphertext", () => {
    process.env.CONFIG_ENCRYPTION_KEY = "test-env-key-at-least-32-characters-long";
    const plain = "secret";
    const a = encryptText(plain, "master1");
    const b = encryptText(plain, "master2");
    assert.notEqual(a, b);
  });

  it("deriveKey is deterministic for same inputs", () => {
    process.env.CONFIG_ENCRYPTION_KEY = "env-key-32-chars-minimum-length!!";
    const k1 = deriveKey("salt123", "pwd");
    const k2 = deriveKey("salt123", "pwd");
    assert.equal(k1.toString("hex"), k2.toString("hex"));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npm test`
Expected: FAIL — `Cannot find module '../src/utils/cryptoHelper.js'`

- [ ] **Step 3: Write minimal implementation**

Create `server/src/utils/cryptoHelper.ts`:
```typescript
import crypto from "crypto";

const SCRYPT_OPTIONS = {N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024};
const FILE_SALT = "node-tools-config-v1";

export function getEnvEncryptionKey(): string {
  const key = process.env.CONFIG_ENCRYPTION_KEY || "";
  if (!key || key.length < 16) {
    throw new Error("CONFIG_ENCRYPTION_KEY 未配置或长度不足（至少 16 字符）");
  }
  return key;
}

export function deriveKey(salt: string, masterPassword: string): Buffer {
  const envKey = getEnvEncryptionKey();
  const input = `${envKey}:${masterPassword || ""}`;
  return crypto.scryptSync(input, salt, 32, SCRYPT_OPTIONS);
}

export function encryptText(plaintext: string, masterPassword: string): string {
  if (!plaintext) return "";
  const key = deriveKey(FILE_SALT, masterPassword);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

export function decryptText(ciphertext: string, masterPassword: string): string {
  if (!ciphertext) return "";
  const key = deriveKey(FILE_SALT, masterPassword);
  const buf = Buffer.from(ciphertext, "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function hashMasterPassword(masterPassword: string, salt: Buffer): string {
  const envKey = getEnvEncryptionKey();
  const hash = crypto.scryptSync(`${envKey}:${masterPassword}`, salt, 32, SCRYPT_OPTIONS);
  return hash.toString("base64");
}

export function verifyMasterPassword(masterPassword: string, saltB64: string, verifierB64: string): boolean {
  const salt = Buffer.from(saltB64, "base64");
  const expected = hashMasterPassword(masterPassword, salt);
  const actual = Buffer.from(verifierB64, "base64");
  const expectedBuf = Buffer.from(expected, "base64");
  if (expectedBuf.length !== actual.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actual);
}

export function generateSalt(): string {
  return crypto.randomBytes(16).toString("base64");
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npm test`
Expected: PASS (cryptoHelper tests)

- [ ] **Step 5: Commit**

```bash
git add server/src/utils/cryptoHelper.ts server/tests/cryptoHelper.test.ts package.json
git commit -m "feat: add AES-256-GCM crypto helper for config storage"
```

---

### Task 3: configStore 配置持久化

**Files:**
- Create: `server/src/types/config.d.ts`
- Create: `server/src/utils/configStore.ts`
- Create: `server/tests/configStore.test.ts`

- [ ] **Step 1: Write config types**

Create `server/src/types/config.d.ts`:
```typescript
export interface SecurityConfig {
  masterPasswordEnabled: boolean;
  masterPasswordSalt: string;
  masterPasswordVerifier: string;
}

export interface RedisConnectionStored {
  id: string;
  name: string;
  host: string;
  port: number;
  db: number;
  username: string;
  passwordEnc: string;
  tls: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ConfigFile {
  version: 1;
  security: SecurityConfig;
  redis: {
    connections: RedisConnectionStored[];
  };
}

export interface RedisConnectionPublic {
  id: string;
  name: string;
  host: string;
  port: number;
  db: number;
  username: string;
  hasPassword: boolean;
  tls: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RedisConnectionInput {
  name: string;
  host: string;
  port: number;
  db?: number;
  username?: string;
  password?: string;
  tls?: boolean;
}
```

- [ ] **Step 2: Write the failing test**

Create `server/tests/configStore.test.ts`:
```typescript
import {describe, it, beforeEach, afterEach} from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import os from "os";

process.env.CONFIG_ENCRYPTION_KEY = "test-env-key-at-least-32-characters-long";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "config-store-"));
  process.env.CONFIG_STORE_DIR = tmpDir;
});

afterEach(() => {
  delete process.env.CONFIG_STORE_DIR;
  fs.rmSync(tmpDir, {recursive: true, force: true});
});

describe("configStore", () => {
  it("creates and lists redis connections without password in response", async () => {
    const {createRedisConnection, listRedisConnections} = await import("../src/utils/configStore.js");
    const conn = createRedisConnection({
      name: "local",
      host: "127.0.0.1",
      port: 6379,
      password: "secret123"
    });
    assert.equal(conn.hasPassword, true);
    assert.equal((conn as any).password, undefined);
    const list = listRedisConnections();
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "local");
  });

  it("update keeps password when password field empty", async () => {
    const {createRedisConnection, updateRedisConnection, getRedisConnectionPassword} = await import("../src/utils/configStore.js");
    const created = createRedisConnection({name: "a", host: "127.0.0.1", port: 6379, password: "old"});
    updateRedisConnection(created.id, {name: "a", host: "127.0.0.1", port: 6379});
    assert.equal(getRedisConnectionPassword(created.id, ""), "old");
  });
});
```

- [ ] **Step 3: Run test to verify it fails**

Run: `npm test -- server/tests/configStore.test.ts`
Expected: FAIL — module not found

- [ ] **Step 4: Implement configStore**

Create `server/src/utils/configStore.ts`:
```typescript
import fs from "fs";
import path from "path";
import crypto from "crypto";
import {fileURLToPath} from "url";
import type {ConfigFile, RedisConnectionInput, RedisConnectionPublic, RedisConnectionStored} from "../types/config.js";
import {
  decryptText,
  encryptText,
  generateSalt,
  getEnvEncryptionKey,
  hashMasterPassword,
  verifyMasterPassword
} from "./cryptoHelper.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.CONFIG_STORE_DIR || path.join(__dirname, "../../data");
const CONFIG_PATH = path.join(DATA_DIR, "configs.json");

const UNLOCK_TTL_MS = 30 * 60 * 1000;
const unlockSessions = new Map<string, {expiresAt: number}>();
const unlockAttempts = new Map<string, {count: number; resetAt: number}>();

let runtimeMasterPassword = "";

function defaultConfig(): ConfigFile {
  return {
    version: 1,
    security: {
      masterPasswordEnabled: false,
      masterPasswordSalt: "",
      masterPasswordVerifier: ""
    },
    redis: {connections: []}
  };
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, {recursive: true});
}

export function loadConfigFile(): ConfigFile {
  ensureDataDir();
  if (!fs.existsSync(CONFIG_PATH)) {
    const cfg = defaultConfig();
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), "utf8");
    return cfg;
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as ConfigFile;
}

function saveConfigFile(config: ConfigFile) {
  ensureDataDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
}

export function assertEncryptionKeyConfigured() {
  getEnvEncryptionKey();
}

function requireUnlocked() {
  const cfg = loadConfigFile();
  if (!cfg.security.masterPasswordEnabled) return;
  if (!runtimeMasterPassword) {
    throw Object.assign(new Error("请先解锁主密码"), {statusCode: 403});
  }
}

function getMasterPasswordForCrypto(): string {
  const cfg = loadConfigFile();
  if (cfg.security.masterPasswordEnabled && !runtimeMasterPassword) {
    throw Object.assign(new Error("请先解锁主密码"), {statusCode: 403});
  }
  return runtimeMasterPassword;
}

function toPublic(conn: RedisConnectionStored): RedisConnectionPublic {
  return {
    id: conn.id,
    name: conn.name,
    host: conn.host,
    port: conn.port,
    db: conn.db,
    username: conn.username,
    hasPassword: Boolean(conn.passwordEnc),
    tls: conn.tls,
    createdAt: conn.createdAt,
    updatedAt: conn.updatedAt
  };
}

export function getConfigStatus() {
  try {
    assertEncryptionKeyConfigured();
  } catch (e) {
    return {
      encryptionConfigured: false,
      masterPasswordEnabled: false,
      unlocked: false,
      connections: [] as RedisConnectionPublic[],
      message: (e as Error).message
    };
  }
  const cfg = loadConfigFile();
  return {
    encryptionConfigured: true,
    masterPasswordEnabled: cfg.security.masterPasswordEnabled,
    unlocked: !cfg.security.masterPasswordEnabled || Boolean(runtimeMasterPassword),
    connections: cfg.redis.connections.map(toPublic),
    message: ""
  };
}

export function setMasterPassword(masterPassword: string, confirmPassword: string) {
  assertEncryptionKeyConfigured();
  if (masterPassword.length < 6) throw new Error("主密码至少 6 位");
  if (masterPassword !== confirmPassword) throw new Error("两次密码不一致");
  const cfg = loadConfigFile();
  const salt = generateSalt();
  const verifier = hashMasterPassword(masterPassword, Buffer.from(salt, "base64"));
  cfg.security = {
    masterPasswordEnabled: true,
    masterPasswordSalt: salt,
    masterPasswordVerifier: verifier
  };
  saveConfigFile(cfg);
  runtimeMasterPassword = masterPassword;
  return {success: true};
}

export function removeMasterPassword(currentPassword: string) {
  const cfg = loadConfigFile();
  if (!cfg.security.masterPasswordEnabled) return {success: true};
  if (!verifyMasterPassword(currentPassword, cfg.security.masterPasswordSalt, cfg.security.masterPasswordVerifier)) {
    throw new Error("主密码错误");
  }
  cfg.security = {masterPasswordEnabled: false, masterPasswordSalt: "", masterPasswordVerifier: ""};
  saveConfigFile(cfg);
  runtimeMasterPassword = "";
  unlockSessions.clear();
  return {success: true};
}

function checkUnlockRateLimit(ip: string) {
  const now = Date.now();
  const entry = unlockAttempts.get(ip) || {count: 0, resetAt: now + 60_000};
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 60_000;
  }
  entry.count += 1;
  unlockAttempts.set(ip, entry);
  if (entry.count > 5) throw Object.assign(new Error("解锁尝试过于频繁，请稍后再试"), {statusCode: 429});
}

export function unlockConfig(masterPassword: string, ip = "local") {
  assertEncryptionKeyConfigured();
  checkUnlockRateLimit(ip);
  const cfg = loadConfigFile();
  if (!cfg.security.masterPasswordEnabled) {
    return {token: "", expiresIn: 0};
  }
  if (!verifyMasterPassword(masterPassword, cfg.security.masterPasswordSalt, cfg.security.masterPasswordVerifier)) {
    throw new Error("主密码错误");
  }
  runtimeMasterPassword = masterPassword;
  const token = crypto.randomUUID();
  unlockSessions.set(token, {expiresAt: Date.now() + UNLOCK_TTL_MS});
  return {token, expiresIn: UNLOCK_TTL_MS};
}

export function lockConfig() {
  runtimeMasterPassword = "";
  unlockSessions.clear();
}

export function validateUnlockToken(token: string | undefined): boolean {
  const cfg = loadConfigFile();
  if (!cfg.security.masterPasswordEnabled) return true;
  if (!token) return false;
  const session = unlockSessions.get(token);
  if (!session || Date.now() > session.expiresAt) {
    unlockSessions.delete(token || "");
    return false;
  }
  session.expiresAt = Date.now() + UNLOCK_TTL_MS;
  return true;
}

export function listRedisConnections(): RedisConnectionPublic[] {
  requireUnlocked();
  return loadConfigFile().redis.connections.map(toPublic);
}

export function createRedisConnection(input: RedisConnectionInput): RedisConnectionPublic {
  requireUnlocked();
  assertEncryptionKeyConfigured();
  const cfg = loadConfigFile();
  if (cfg.redis.connections.some(c => c.name === input.name)) {
    throw new Error("连接名称已存在");
  }
  const now = new Date().toISOString();
  const stored: RedisConnectionStored = {
    id: crypto.randomUUID(),
    name: input.name.trim(),
    host: input.host.trim(),
    port: input.port || 6379,
    db: input.db ?? 0,
    username: input.username?.trim() || "",
    passwordEnc: encryptText(input.password || "", getMasterPasswordForCrypto()),
    tls: Boolean(input.tls),
    createdAt: now,
    updatedAt: now
  };
  cfg.redis.connections.push(stored);
  saveConfigFile(cfg);
  return toPublic(stored);
}

export function updateRedisConnection(id: string, input: RedisConnectionInput): RedisConnectionPublic {
  requireUnlocked();
  const cfg = loadConfigFile();
  const idx = cfg.redis.connections.findIndex(c => c.id === id);
  if (idx < 0) throw new Error("连接不存在");
  if (cfg.redis.connections.some(c => c.name === input.name && c.id !== id)) {
    throw new Error("连接名称已存在");
  }
  const prev = cfg.redis.connections[idx];
  prev.name = input.name.trim();
  prev.host = input.host.trim();
  prev.port = input.port || 6379;
  prev.db = input.db ?? 0;
  prev.username = input.username?.trim() || "";
  if (input.password) {
    prev.passwordEnc = encryptText(input.password, getMasterPasswordForCrypto());
  }
  prev.tls = Boolean(input.tls);
  prev.updatedAt = new Date().toISOString();
  saveConfigFile(cfg);
  return toPublic(prev);
}

export function deleteRedisConnection(id: string) {
  requireUnlocked();
  const cfg = loadConfigFile();
  cfg.redis.connections = cfg.redis.connections.filter(c => c.id !== id);
  saveConfigFile(cfg);
}

export function getRedisConnectionPassword(id: string, masterPasswordOverride = ""): string {
  const mp = masterPasswordOverride || getMasterPasswordForCrypto();
  const cfg = loadConfigFile();
  const conn = cfg.redis.connections.find(c => c.id === id);
  if (!conn) throw new Error("连接不存在");
  return decryptText(conn.passwordEnc, mp);
}

export function getRedisConnectionConfig(id: string) {
  requireUnlocked();
  const cfg = loadConfigFile();
  const conn = cfg.redis.connections.find(c => c.id === id);
  if (!conn) throw new Error("连接不存在");
  return {
    ...conn,
    password: getRedisConnectionPassword(id)
  };
}
```

**Fix typos when implementing:** `verifyMasterPassword` (not `verifyMaster-Password`), remove stray `:6379,` line in createRedisConnection.

- [ ] **Step 5: Run tests**

Run: `npm test`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add server/src/types/config.d.ts server/src/utils/configStore.ts server/tests/configStore.test.ts
git commit -m "feat: add encrypted configStore for redis connections"
```

---

### Task 4: redisService 连接池与 Redis 操作

**Files:**
- Create: `server/src/utils/redisService.ts`

- [ ] **Step 1: Implement redisService**

Create `server/src/utils/redisService.ts`:
```typescript
import Redis from "ioredis";
import {getRedisConnectionConfig} from "./configStore.js";

const IDLE_MS = 5 * 60 * 1000;
const COMMAND_TIMEOUT = 5000;

interface PooledClient {
  client: Redis;
  lastUsed: number;
  timer: NodeJS.Timeout;
}

const pool = new Map<string, PooledClient>();

export type RedisKeyType = "string" | "hash" | "list" | "set" | "zset";

export interface ScanResult {
  cursor: string;
  keys: string[];
  hasMore: boolean;
}

export interface KeyDetailBase {
  key: string;
  type: RedisKeyType;
  ttl: number;
}

export type KeyDetail =
  | (KeyDetailBase & {type: "string"; value: string; encoding: "utf8" | "binary"})
  | (KeyDetailBase & {type: "hash"; value: Record<string, string>})
  | (KeyDetailBase & {type: "list"; value: string[]})
  | (KeyDetailBase & {type: "set"; value: string[]})
  | (KeyDetailBase & {type: "zset"; value: {member: string; score: number}[]});

function scheduleIdleDisconnect(connectionId: string, entry: PooledClient) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    entry.client.disconnect();
    pool.delete(connectionId);
  }, IDLE_MS);
}

export function evictConnection(connectionId: string) {
  const entry = pool.get(connectionId);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.client.disconnect();
  pool.delete(connectionId);
}

async function getClient(connectionId: string): Promise<Redis> {
  const existing = pool.get(connectionId);
  if (existing) {
    existing.lastUsed = Date.now();
    scheduleIdleDisconnect(connectionId, existing);
    return existing.client;
  }
  const cfg = getRedisConnectionConfig(connectionId);
  const client = new Redis({
    host: cfg.host,
    port: cfg.port,
    db: cfg.db,
    username: cfg.username || undefined,
    password: cfg.password || undefined,
    tls: cfg.tls ? {} : undefined,
    connectTimeout: COMMAND_TIMEOUT,
    commandTimeout: COMMAND_TIMEOUT,
    maxRetriesPerRequest: 1,
    lazyConnect: true
  });
  await client.connect();
  await client.ping();
  const entry: PooledClient = {client, lastUsed: Date.now(), timer: setTimeout(() => {}, 0)};
  pool.set(connectionId, entry);
  scheduleIdleDisconnect(connectionId, entry);
  return client;
}

export async function testConnection(connectionId: string) {
  const client = await getClient(connectionId);
  return client.ping();
}

export async function testEphemeralConnection(input: {
  host: string; port: number; db?: number; username?: string; password?: string; tls?: boolean;
}) {
  const client = new Redis({
    host: input.host,
    port: input.port,
    db: input.db ?? 0,
    username: input.username || undefined,
    password: input.password || undefined,
    tls: input.tls ? {} : undefined,
    connectTimeout: COMMAND_TIMEOUT,
    commandTimeout: COMMAND_TIMEOUT,
    maxRetriesPerRequest: 1,
    lazyConnect: true
  });
  try {
    await client.connect();
    return await client.ping();
  } finally {
    client.disconnect();
  }
}

export async function scanKeys(connectionId: string, pattern = "*", cursor = "0", count = 50): Promise<ScanResult> {
  const client = await getClient(connectionId);
  const [nextCursor, keys] = await client.scan(cursor, "MATCH", pattern, "COUNT", count);
  return {cursor: nextCursor, keys, hasMore: nextCursor !== "0"};
}

function isUtf8(buf: Buffer) {
  return buf.toString("utf8") === buf.toString("latin1") || !buf.includes(0);
}

export async function getKeyDetail(connectionId: string, key: string): Promise<KeyDetail> {
  const client = await getClient(connectionId);
  const [type, ttl] = await Promise.all([client.type(key), client.ttl(key)]);
  if (type === "none") throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
  const base = {key, ttl, type: type as RedisKeyType};
  switch (type) {
    case "string": {
      const buf = await client.getBuffer(key);
      if (!buf) return {...base, type: "string", value: "", encoding: "utf8"};
      const encoding = isUtf8(buf) ? "utf8" : "binary";
      return {...base, type: "string", value: encoding === "utf8" ? buf.toString("utf8") : buf.toString("hex"), encoding};
    }
    case "hash": {
      const value = await client.hgetall(key);
      return {...base, type: "hash", value};
    }
    case "list": {
      const value = await client.lrange(key, 0, -1);
      return {...base, type: "list", value};
    }
    case "set": {
      const value = await client.smembers(key);
      return {...base, type: "set", value};
    }
    case "zset": {
      const raw = await client.zrange(key, 0, -1, "WITHSCORES");
      const value: {member: string; score: number}[] = [];
      for (let i = 0; i < raw.length; i += 2) value.push({member: raw[i], score: Number(raw[i + 1])});
      return {...base, type: "zset", value};
    }
    default:
      throw new Error(`不支持的数据类型: ${type}`);
  }
}

async function applyTtl(client: Redis, key: string, ttl?: number) {
  if (ttl && ttl > 0) await client.expire(key, ttl);
}

export async function createKey(connectionId: string, body: {
  key: string; type: RedisKeyType; value?: unknown; ttl?: number;
}) {
  const client = await getClient(connectionId);
  const {key, type} = body;
  if (await client.exists(key)) throw new Error("Key 已存在");
  switch (type) {
    case "string":
      await client.set(key, String(body.value ?? ""));
      break;
    case "hash": {
      const obj = (body.value || {}) as Record<string, string>;
      if (Object.keys(obj).length) await client.hset(key, obj);
      else await client.hset(key, "_placeholder", "");
      break;
    }
    case "list": {
      const arr = (body.value || []) as string[];
      if (arr.length) await client.rpush(key, ...arr);
      else await client.rpush(key, "");
      break;
    }
    case "set": {
      const arr = (body.value || []) as string[];
      if (arr.length) await client.sadd(key, ...arr);
      else await client.sadd(key, "_placeholder");
      break;
    }
    case "zset": {
      const arr = (body.value || []) as {member: string; score: number}[];
      for (const item of arr) await client.zadd(key, item.score, item.member);
      if (!arr.length) await client.zadd(key, 0, "_placeholder");
      break;
    }
  }
  await applyTtl(client, key, body.ttl);
}

export async function updateKey(connectionId: string, body: {
  key: string; type?: RedisKeyType; value?: unknown; ttl?: number;
}) {
  const client = await getClient(connectionId);
  const exists = await client.exists(body.key);
  if (!exists) throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
  if (body.ttl !== undefined && body.value === undefined) {
    if (body.ttl > 0) await client.expire(body.key, body.ttl);
    else await client.persist(body.key);
    return;
  }
  const detail = await getKeyDetail(connectionId, body.key);
  switch (detail.type) {
    case "string":
      await client.set(body.key, String(body.value ?? ""));
      break;
    case "hash": {
      await client.del(body.key);
      await client.hset(body.key, (body.value || {}) as Record<string, string>);
      break;
    }
    case "list": {
      const arr = (body.value || []) as string[];
      await client.del(body.key);
      if (arr.length) await client.rpush(body.key, ...arr);
      break;
    }
    case "set": {
      const arr = (body.value || []) as string[];
      await client.del(body.key);
      if (arr.length) await client.sadd(body.key, ...arr);
      break;
    }
    case "zset": {
      const arr = (body.value || []) as {member: string; score: number}[];
      await client.del(body.key);
      for (const item of arr) await client.zadd(body.key, item.score, item.member);
      break;
    }
  }
  if (body.ttl !== undefined) await applyTtl(client, body.key, body.ttl);
}

export async function deleteKey(connectionId: string, key: string) {
  const client = await getClient(connectionId);
  const n = await client.del(key);
  if (!n) throw Object.assign(new Error("Key 不存在"), {statusCode: 404});
}

export async function upsertHashField(connectionId: string, key: string, field: string, value: string) {
  const client = await getClient(connectionId);
  if ((await client.type(key)) !== "hash") throw new Error("Key 类型不是 hash");
  await client.hset(key, field, value);
}

export async function deleteHashField(connectionId: string, key: string, field: string) {
  const client = await getClient(connectionId);
  await client.hdel(key, field);
}

export async function pushListItem(connectionId: string, key: string, value: string, position: "left" | "right" = "right") {
  const client = await getClient(connectionId);
  if ((await client.type(key)) !== "list") throw new Error("Key 类型不是 list");
  position === "left" ? await client.lpush(key, value) : await client.rpush(key, value);
}

export async function deleteListItem(connectionId: string, key: string, opts: {value?: string; index?: number}) {
  const client = await getClient(connectionId);
  if (opts.value !== undefined) {
    await client.lrem(key, 1, opts.value);
  } else if (opts.index !== undefined) {
    const val = await client.lindex(key, opts.index);
    if (val !== null) await client.lrem(key, 1, val);
  }
}

export async function addSetMember(connectionId: string, key: string, member: string) {
  const client = await getClient(connectionId);
  if ((await client.type(key)) !== "set") throw new Error("Key 类型不是 set");
  await client.sadd(key, member);
}

export async function deleteSetMember(connectionId: string, key: string, member: string) {
  const client = await getClient(connectionId);
  await client.srem(key, member);
}

export async function upsertZSetMember(connectionId: string, key: string, member: string, score: number) {
  const client = await getClient(connectionId);
  if ((await client.type(key)) !== "zset") throw new Error("Key 类型不是 zset");
  await client.zadd(key, score, member);
}

export async function deleteZSetMember(connectionId: string, key: string, member: string) {
  const client = await getClient(connectionId);
  await client.zrem(key, member);
}
```

- [ ] **Step 2: Manual smoke test (requires local Redis)**

Run with Redis running locally:
```bash
CONFIG_ENCRYPTION_KEY="dev-key-at-least-32-characters-long!!" npx tsx -e "
import {createRedisConnection} from './server/src/utils/configStore.ts';
import {scanKeys, createKey, getKeyDetail, deleteKey} from './server/src/utils/redisService.ts';
const c = createRedisConnection({name:'t',host:'127.0.0.1',port:6379});
await createKey(c.id,{key:'plan:test',type:'string',value:'hello'});
console.log(await getKeyDetail(c.id,'plan:test'));
console.log(await scanKeys(c.id,'plan:*'));
await deleteKey(c.id,'plan:test');
"
```

Expected: prints key detail and scan result without error

- [ ] **Step 3: Commit**

```bash
git add server/src/utils/redisService.ts
git commit -m "feat: add redisService with connection pool and CRUD"
```

---

### Task 5: Redis HTTP 路由

**Files:**
- Create: `server/src/routes/redis.ts`
- Modify: `server/src/index.ts`

- [ ] **Step 1: Create redis routes**

Create `server/src/routes/redis.ts`:
```typescript
import {FastifyInstance} from "fastify";
import {Result} from "../entity/Result.js";
import * as configStore from "../utils/configStore.js";
import * as redisService from "../utils/redisService.js";

function getUnlockToken(request: {headers: Record<string, unknown>}) {
  const h = request.headers["x-config-unlock-token"];
  return typeof h === "string" ? h : undefined;
}

function ensureAccess(request: {headers: Record<string, unknown>; ip: string}) {
  const status = configStore.getConfigStatus();
  if (!status.encryptionConfigured) throw Object.assign(new Error(status.message), {statusCode: 500});
  if (status.masterPasswordEnabled && !configStore.validateUnlockToken(getUnlockToken(request))) {
    throw Object.assign(new Error("请先解锁主密码"), {statusCode: 403});
  }
}

function handleError(err: unknown) {
  const e = err as Error & {statusCode?: number};
  if (e.statusCode === 403) return Result.error(403, e.message);
  if (e.statusCode === 404) return Result.error(404, e.message);
  if (e.statusCode === 429) return Result.error(429, e.message);
  return Result.errorMsg(e.message || "操作失败");
}

export async function redisRoutes(fastify: FastifyInstance) {
  fastify.get("/config/status", async () => Result.ok(configStore.getConfigStatus()));

  fastify.post("/config/unlock", async (request) => {
    try {
      const {masterPassword} = request.body as {masterPassword: string};
      const ip = request.ip;
      return Result.ok(configStore.unlockConfig(masterPassword, ip));
    } catch (e) { return handleError(e); }
  });

  fastify.post("/config/lock", async () => {
    configStore.lockConfig();
    return Result.ok(null);
  });

  fastify.post("/config/master-password", async (request) => {
    try {
      const {masterPassword, confirmPassword} = request.body as {masterPassword: string; confirmPassword: string};
      return Result.ok(configStore.setMasterPassword(masterPassword, confirmPassword));
    } catch (e) { return handleError(e); }
  });

  fastify.delete("/config/master-password", async (request) => {
    try {
      const {currentPassword} = request.body as {currentPassword: string};
      return Result.ok(configStore.removeMasterPassword(currentPassword));
    } catch (e) { return handleError(e); }
  });

  fastify.get("/connections", async (request) => {
    try { ensureAccess(request); return Result.ok(configStore.listRedisConnections()); }
    catch (e) { return handleError(e); }
  });

  fastify.post("/connections", async (request) => {
    try {
      ensureAccess(request);
      const body = request.body as import("../types/config.js").RedisConnectionInput;
      return Result.ok(configStore.createRedisConnection(body));
    } catch (e) { return handleError(e); }
  });

  fastify.put("/connections/:id", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const body = request.body as import("../types/config.js").RedisConnectionInput;
      redisService.evictConnection(id);
      return Result.ok(configStore.updateRedisConnection(id, body));
    } catch (e) { return handleError(e); }
  });

  fastify.delete("/connections/:id", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      configStore.deleteRedisConnection(id);
      redisService.evictConnection(id);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.post("/connections/:id/test", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      await redisService.testConnection(id);
      return Result.ok({ok: true});
    } catch (e) { return handleError(e); }
  });

  fastify.post("/connections/test", async (request) => {
    try {
      ensureAccess(request);
      const body = request.body as {host: string; port: number; db?: number; username?: string; password?: string; tls?: boolean};
      await redisService.testEphemeralConnection(body);
      return Result.ok({ok: true});
    } catch (e) { return handleError(e); }
  });

  fastify.post("/connections/:id/keys/scan", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {pattern, cursor, count} = request.body as {pattern?: string; cursor?: string; count?: number};
      return Result.ok(await redisService.scanKeys(id, pattern, cursor, count));
    } catch (e) { return handleError(e); }
  });

  fastify.get("/connections/:id/keys/detail", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {key} = request.query as {key: string};
      return Result.ok(await redisService.getKeyDetail(id, key));
    } catch (e) { return handleError(e); }
  });

  fastify.post("/connections/:id/keys", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      await redisService.createKey(id, request.body as any);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.put("/connections/:id/keys", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      await redisService.updateKey(id, request.body as any);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.delete("/connections/:id/keys", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {key} = request.query as {key: string};
      await redisService.deleteKey(id, key);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.post("/connections/:id/keys/hash/field", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {key, field, value} = request.body as {key: string; field: string; value: string};
      await redisService.upsertHashField(id, key, field, value);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.delete("/connections/:id/keys/hash/field", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {key, field} = request.body as {key: string; field: string};
      await redisService.deleteHashField(id, key, field);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.post("/connections/:id/keys/list/item", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {key, value, position} = request.body as {key: string; value: string; position?: "left" | "right"};
      await redisService.pushListItem(id, key, value, position);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.delete("/connections/:id/keys/list/item", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const body = request.body as {key: string; value?: string; index?: number};
      await redisService.deleteListItem(id, body.key, body);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.post("/connections/:id/keys/set/member", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {key, member} = request.body as {key: string; member: string};
      await redisService.addSetMember(id, key, member);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.delete("/connections/:id/keys/set/member", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {key, member} = request.body as {key: string; member: string};
      await redisService.deleteSetMember(id, key, member);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.post("/connections/:id/keys/zset/member", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {key, member, score} = request.body as {key: string; member: string; score: number};
      await redisService.upsertZSetMember(id, key, member, score);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });

  fastify.delete("/connections/:id/keys/zset/member", async (request) => {
    try {
      ensureAccess(request);
      const {id} = request.params as {id: string};
      const {key, member} = request.body as {key: string; member: string};
      await redisService.deleteZSetMember(id, key, member);
      return Result.ok(null);
    } catch (e) { return handleError(e); }
  });
}
```

**Fix when implementing:** export `RedisConnectionInput` type from configStore or import from `../types/config.js` in routes.

- [ ] **Step 2: Register routes in index.ts**

Modify `server/src/index.ts`:
```typescript
import {redisRoutes} from "./routes/redis.js";
// after other registers:
await fastify.register(redisRoutes, {prefix: "/redis"});
// in setNotFoundHandler, add:
url.startsWith("/redis") ||
```

- [ ] **Step 3: Manual API test**

Run server:
```bash
CONFIG_ENCRYPTION_KEY="dev-key-at-least-32-characters-long!!" npm run dev:server
```

Run:
```bash
curl -s http://localhost:3000/redis/config/status | jq
```

Expected: `{ code: 200, result: { encryptionConfigured: true, ... } }`

- [ ] **Step 4: Commit**

```bash
git add server/src/routes/redis.ts server/src/index.ts
git commit -m "feat: add /redis API routes"
```

---

### Task 6: 前端类型与 HTTP 封装

**Files:**
- Create: `client/src/types/Redis.d.ts`
- Create: `client/src/http/redis.ts`
- Modify: `client/src/http/index.ts`

- [ ] **Step 1: Create Redis.d.ts**

Create `client/src/types/Redis.d.ts`:
```typescript
declare namespace RedisTool {
  type KeyType = "string" | "hash" | "list" | "set" | "zset";

  interface Connection {
    id: string;
    name: string;
    host: string;
    port: number;
    db: number;
    username: string;
    hasPassword: boolean;
    tls: boolean;
    createdAt: string;
    updatedAt: string;
  }

  interface ConnectionInput {
    name: string;
    host: string;
    port: number;
    db?: number;
    username?: string;
    password?: string;
    tls?: boolean;
  }

  interface ConfigStatus {
    encryptionConfigured: boolean;
    masterPasswordEnabled: boolean;
    unlocked: boolean;
    connections: Connection[];
    message: string;
  }

  interface ScanResult {
    cursor: string;
    keys: string[];
    hasMore: boolean;
  }

  type KeyDetail =
    | { key: string; type: "string"; ttl: number; value: string; encoding: "utf8" | "binary" }
    | { key: string; type: "hash"; ttl: number; value: Record<string, string> }
    | { key: string; type: "list"; ttl: number; value: string[] }
    | { key: string; type: "set"; ttl: number; value: string[] }
    | { key: string; type: "zset"; ttl: number; value: { member: string; score: number }[] };
}
```

- [ ] **Step 2: Create redis http module**

Create `client/src/http/redis.ts`:
```typescript
import defaultInstance from "./defaultInstance.ts";

const BASE_URL = "http://localhost:3000/redis";
const TOKEN_KEY = "redis_unlock_token";

function authHeaders() {
  const token = sessionStorage.getItem(TOKEN_KEY);
  return token ? {"X-Config-Unlock-Token": token} : {};
}

function saveUnlockToken(token: string) {
  if (token) sessionStorage.setItem(TOKEN_KEY, token);
  else sessionStorage.removeItem(TOKEN_KEY);
}

function getConfigStatus() {
  return defaultInstance.get<RedisTool.ConfigStatus>(BASE_URL + "/config/status");
}

function unlock(masterPassword: string) {
  return defaultInstance.post<{token: string; expiresIn: number}>(BASE_URL + "/config/unlock", {masterPassword}, {headers: authHeaders()});
}

function lock() {
  saveUnlockToken("");
  return defaultInstance.post(BASE_URL + "/config/lock", {}, {headers: authHeaders()});
}

function setMasterPassword(masterPassword: string, confirmPassword: string) {
  return defaultInstance.post(BASE_URL + "/config/master-password", {masterPassword, confirmPassword}, {headers: authHeaders()});
}

function removeMasterPassword(currentPassword: string) {
  return defaultInstance.post(BASE_URL + "/config/master-password/remove", {currentPassword}, {headers: authHeaders()});
}

function listConnections() {
  return defaultInstance.get<RedisTool.Connection[]>(BASE_URL + "/connections", undefined, {headers: authHeaders()});
}

function createConnection(data: RedisTool.ConnectionInput) {
  return defaultInstance.post<RedisTool.Connection>(BASE_URL + "/connections", data, {headers: authHeaders()});
}

function updateConnection(id: string, data: RedisTool.ConnectionInput) {
  return defaultInstance.post<RedisTool.Connection>(BASE_URL + "/connections/" + id, data, {headers: authHeaders()});
}

function deleteConnection(id: string) {
  return defaultInstance.post(BASE_URL + "/connections/" + id + "/delete", {}, {headers: authHeaders()});
}

function testConnection(id: string) {
  return defaultInstance.post<{ok: boolean}>(BASE_URL + "/connections/" + id + "/test", {}, {headers: authHeaders()});
}

function testEphemeralConnection(data: RedisTool.ConnectionInput) {
  return defaultInstance.post<{ok: boolean}>(BASE_URL + "/connections/test", data, {headers: authHeaders()});
}

function scanKeys(connectionId: string, body: {pattern?: string; cursor?: string; count?: number}) {
  return defaultInstance.post<RedisTool.ScanResult>(BASE_URL + "/connections/" + connectionId + "/keys/scan", body, {headers: authHeaders()});
}

function getKeyDetail(connectionId: string, key: string) {
  return defaultInstance.get<RedisTool.KeyDetail>(BASE_URL + "/connections/" + connectionId + "/keys/detail", {key}, {headers: authHeaders()});
}

function createKey(connectionId: string, body: {key: string; type: RedisTool.KeyType; value?: unknown; ttl?: number}) {
  return defaultInstance.post(BASE_URL + "/connections/" + connectionId + "/keys", body, {headers: authHeaders()});
}

function updateKey(connectionId: string, body: {key: string; value?: unknown; ttl?: number}) {
  return defaultInstance.post(BASE_URL + "/connections/" + connectionId + "/keys/update", body, {headers: authHeaders()});
}

function deleteKey(connectionId: string, key: string) {
  return defaultInstance.post(BASE_URL + "/connections/" + connectionId + "/keys/delete", {key}, {headers: authHeaders()});
}

// hash/list/set/zset sub-ops — mirror server paths using defaultInstance.post/delete as appropriate

export default {
  saveUnlockToken,
  getConfigStatus,
  unlock,
  lock,
  setMasterPassword,
  removeMasterPassword,
  listConnections,
  createConnection,
  updateConnection,
  deleteConnection,
  testConnection,
  testEphemeralConnection,
  scanKeys,
  getKeyDetail,
  createKey,
  updateKey,
  deleteKey
};
```

**Fix when implementing:** Use correct HTTP verbs matching server (`PUT`/`DELETE` via axios). Extend `defaultInstance` or use axios directly for PUT/DELETE:

```typescript
import axios from "axios";
// updateConnection: axios.put(...)
// deleteConnection: axios.delete(...)
// deleteKey: axios.delete(BASE_URL + `/connections/${id}/keys?key=${encodeURIComponent(key)}`, {headers})
```

Complete all sub-op functions before commit.

- [ ] **Step 3: Export from index.ts**

```typescript
import redis from "./redis.ts";
export { http, tencentCos, json, iconfont, redis };
```

- [ ] **Step 4: Commit**

```bash
git add client/src/types/Redis.d.ts client/src/http/redis.ts client/src/http/index.ts
git commit -m "feat: add redis client types and HTTP module"
```

---

### Task 7: 格式化工具函数

**Files:**
- Create: `client/src/utils/redisFormat.ts`

- [ ] **Step 1: Implement redisFormat.ts**

```typescript
export type StringViewMode = "json-pretty" | "json-compact" | "text" | "hex";

export function tryParseJson(text: string): {ok: true; data: unknown} | {ok: false; error: string} {
  try {
    return {ok: true, data: JSON.parse(text)};
  } catch (e) {
    return {ok: false, error: (e as Error).message};
  }
}

export function formatStringView(raw: string, mode: StringViewMode, encoding: "utf8" | "binary" = "utf8"): string {
  if (mode === "hex" || encoding === "binary") return raw;
  if (mode === "text") return raw;
  const parsed = tryParseJson(raw);
  if (!parsed.ok) return raw;
  return mode === "json-compact" ? JSON.stringify(parsed.data) : JSON.stringify(parsed.data, null, 2);
}

export function canUseJsonPretty(raw: string): boolean {
  return tryParseJson(raw).ok;
}

export function textToHex(text: string): string {
  return Buffer.from(text, "utf8").toString("hex");
}

export function hexToText(hex: string): string {
  return Buffer.from(hex, "hex").toString("utf8");
}
```

- [ ] **Step 2: Commit**

```bash
git add client/src/utils/redisFormat.ts
git commit -m "feat: add redis string formatting helpers"
```

---

### Task 8: 类型编辑器组件

**Files:**
- Create: `client/src/components/redis/StringEditor.tsx`
- Create: `client/src/components/redis/HashEditor.tsx`
- Create: `client/src/components/redis/ListEditor.tsx`
- Create: `client/src/components/redis/SetEditor.tsx`
- Create: `client/src/components/redis/ZSetEditor.tsx`

- [ ] **Step 1: StringEditor**

Props: `{ value: string; encoding: "utf8" | "binary"; onChange: (v: string) => void; onSave: () => void; saving: boolean }`

- Segmented 切换：`JSON 美化 | JSON 压缩 | 文本 | Hex`
- 非法 JSON 时禁用 JSON 模式并 Alert 提示
- TextArea 编辑 + 保存 Button

- [ ] **Step 2: HashEditor**

Props: `{ connectionId: string; redisKey: string; value: Record<string, string>; onRefresh: () => void }`

- Ant Design Table columns: field, value, actions
- 新增行 Modal；删除 Popconfirm
- 调用 `redis.upsertHashField` / `redis.deleteHashField`
- value 列旁「JSON 预览」按钮（Modal 只读，不影响存储）

- [ ] **Step 3: ListEditor**

- 每项 Input + 删除按钮
- 顶部/底部「添加」Input
- 调用 list item API

- [ ] **Step 4: SetEditor**

- Tag 列表 closable + Input 添加
- 调用 set member API

- [ ] **Step 5: ZSetEditor**

- Table: score (InputNumber), member (Input), actions
- 调用 zset member API

- [ ] **Step 6: Commit**

```bash
git add client/src/components/redis/
git commit -m "feat: add redis type-specific editor components"
```

---

### Task 9: RedisPage 主页面

**Files:**
- Create: `client/src/pages/RedisPage.tsx`
- Modify: `client/src/main.tsx`
- Modify: `client/src/pages/HomePage.tsx`

- [ ] **Step 1: RedisPage 骨架 — 三栏布局**

```tsx
// 使用 Flex + 固定宽度左栏(260px) + 中栏(320px) + 右栏 flex-1
// 页面加载: getConfigStatus()
// 若 !encryptionConfigured → Alert 提示配置 CONFIG_ENCRYPTION_KEY
// 若 masterPasswordEnabled && !unlocked → Unlock Modal
```

State 要点:
- `connections`, `activeConnectionId`, `pattern`, `cursor`, `keys[]`, `selectedKey`, `keyDetail`, `loading`

- [ ] **Step 2: 连接管理左栏**

- List 展示连接，点击选中
- 按钮：新建、编辑、删除(Popconfirm)、测试
- ConnectionModal：Form 字段 name/host/port/db/username/password/tls
- 新建时可「测试连接」调用 `testEphemeralConnection`
- 保存调用 create/update API

- [ ] **Step 3: Key 列表中栏**

- Input.Search pattern + Button 扫描（重置 cursor）
- List 展示 keys，点击加载 detail
- Button「加载更多」当 hasMore
- Button「新建 Key」打开 Modal（key名、type Select、初始值、ttl）

- [ ] **Step 4: 值编辑右栏**

- 显示 Tag(type)、TTL InputNumber + 保存 TTL
- switch(keyDetail.type) 渲染对应 Editor
- 删除 Key Popconfirm
- String 全量保存走 updateKey；复合类型走 sub-ops + refresh

- [ ] **Step 5: 主密码设置（齿轮 Modal）**

- 设置主密码 / 关闭主密码
- 锁定按钮调用 lock()

- [ ] **Step 6: 注册路由与首页入口**

`client/src/main.tsx`:
```tsx
import RedisPage from './pages/RedisPage'
<Route path="/redis" element={<RedisPage />} />
```

`HomePage.tsx` menuItems 追加:
```tsx
{
  path: '/redis',
  title: 'Redis 管理',
  description: 'Redis 连接管理，五种数据类型增删改查',
  icon: DatabaseOutlined,
}
```

- [ ] **Step 7: Commit**

```bash
git add client/src/pages/RedisPage.tsx client/src/main.tsx client/src/pages/HomePage.tsx
git commit -m "feat: add Redis management page with three-column layout"
```

---

### Task 10: 联调与验收

**Files:** none (manual)

- [ ] **Step 1: 配置环境**

在 `.env` 设置:
```env
CONFIG_ENCRYPTION_KEY=your-random-32-char-key-here!!!!!!
```

- [ ] **Step 2: 启动开发环境**

```bash
npm run dev
```

- [ ] **Step 3: 执行 spec 验收清单**

1. 访问 `http://localhost:5173/redis`
2. 进入 Redis 管理 → 新建连接 → 测试 → 保存
3. 重启 `dev:server` → 连接仍在
4. 设置主密码 → 锁定 → 解锁 → 继续操作
5. SCAN `*` 与 pattern `user:*`
6. 五种类型各走一遍：新建 → 读 → 改 → 删
7. String JSON 美化 / Hex 切换
8. 删除连接成功

- [ ] **Step 4: 运行单元测试**

```bash
npm test
```

Expected: all PASS

- [ ] **Step 5: Final commit (if fixes needed)**

```bash
git add -A
git commit -m "fix: redis management integration fixes"
```

---

## Spec Coverage Checklist

| Spec 需求 | Task |
|-----------|------|
| configs.json 加密持久化 | Task 2, 3 |
| 环境变量 + 可选主密码 | Task 2, 3, 5, 9 |
| 多命名连接 | Task 3, 5, 9 |
| SCAN + pattern | Task 4, 5, 9 |
| 五种类型 CRUD | Task 4, 5, 8, 9 |
| 格式化多视图 | Task 7, 8 |
| 解锁 token 会话 | Task 3, 5, 6 |
| 连接池 5min 空闲断开 | Task 4 |
| .gitignore server/data | Task 1 |
| 首页入口 + 路由 | Task 9 |
| 方案 3 不做 | N/A |

## Self-Review Notes

- Plan uses `node:test` (built-in) since project has no Jest/Vitest — covers crypto/configStore only; Redis ops verified manually.
- Fix typos noted in Task 3/5 when implementing (`verifyMasterPassword`, HTTP verbs in client).
- `removeMasterPassword` server route uses DELETE with body — Fastify supports this; client must use axios.delete with data.
- Export `RedisConnectionInput` from `server/src/types/config.d.ts`, not configStore namespace.

---

**Plan complete and saved to `docs/superpowers/plans/2026-05-23-redis-management.md`. Two execution options:**

**1. Subagent-Driven (recommended)** — 每个 Task 派发独立 subagent，任务间 review，迭代快

**2. Inline Execution** — 在本会话按 Task 顺序直接实现，分批 checkpoint Review

**Which approach?**
