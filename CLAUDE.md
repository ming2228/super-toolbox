# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A Node.js tools web application with a Fastify backend and React frontend. Provides utilities for:
- JSON formatting, Base64 encoding/decoding, Unix timestamp conversion
- Tencent COS (Cloud Object Storage) management: file upload, listing, deletion

## Environment Variables

Required for Tencent COS features (set in `.env`):
- `COS_SECRET_ID` - Tencent Cloud SecretId
- `COS_SECRET_KEY` - Tencent Cloud SecretKey
- `COS_REGION` - Default region (optional)
- `COS_CDN_DOMAINS` - Custom CDN domains as JSON (optional)

## Commands

```bash
# Development (runs both server and client with hot reload)
npm run dev

# Development - server only
npm run dev:server

# Development - client only
npm run dev:client

# Build client for production
npm run build

# Run server in production mode (requires client build first)
npm start
```

## Architecture

### Server (`server/src/`)
- **Entry point**: `server/src/index.ts` - Fastify app with CORS, multipart (1GB file limit), static file serving
- **Routes**: Plugin-based modules in `server/src/routes/`, each registered with a prefix:
  - `format.ts` → `/json` prefix: JSON format, Base64 encode/decode, timestamp
  - `tencentCos.ts` → `/tencentCos` prefix: COS bucket/object operations
- **Response pattern**: `Result<T>` class (`server/src/entity/Result.ts`) wraps most API responses with `code`, `message`, `result` fields. Note: `format.ts` routes return `{success, result/error}` directly instead of using Result class

### Client (`client/`)
- **Tech**: React 19 + Vite 8 + Ant Design 6 + react-router-dom 7
- **tsconfig**: Separate `client/tsconfig.json` (root tsconfig is server-only)
- **Structure**:
  - `client/src/main.tsx` - Entry point with router setup
  - `client/src/pages/` - Route components (HomePage, JsonToolsPage, TencentCosPage)
  - `client/src/http/` - Axios instances and API modules

### Development Flow
- Server runs on port 3000 with nodemon + tsx for hot reload
- Client connects directly to `http://localhost:3000` for API calls (no Vite proxy)
- Production: server serves built client static files with SPA fallback

## Adding New Tools

1. Create route module in `server/src/routes/newTool.ts` exporting `async function newToolRoutes(fastify: FastifyInstance)`
2. Register route in `server/src/index.ts`: `await fastify.register(newToolRoutes, {prefix: "/newTool"})`
3. Create page component in `client/src/pages/NewToolPage.tsx`
4. Add route in `client/src/main.tsx` and link in `client/src/pages/HomePage.tsx` menuItems