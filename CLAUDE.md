# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A Node.js tools web application with a Fastify backend and React frontend. Provides utilities for:
- JSON formatting, Base64 encoding/decoding, Unix timestamp conversion
- Tencent COS (Cloud Object Storage) management: file upload, listing, deletion
- SVG → Iconfont: batch convert SVG icons to web font packages (web UI)
- Text → SVG Path: convert Chinese/text to path-only SVG via opentype.js (for iconfont pipeline)
- Document viewer: PDF (react-pdf) / DOCX (mammoth) client preview; DOC via server word-extractor → HTML

## Environment Variables

Server auto-creates `.env` from `.env.example` if `.env` doesn't exist on startup.

- `CONFIG_ENCRYPTION_KEY` - Master key for encrypting stored configs (32+ char random string)

Tencent COS credentials are **not** read from `.env`. Multi-account COS is managed via the Vault UI after unlock (SQLite `cos_account` via `cosAccountStore.ts`). Legacy `.env` vars `COS_SECRET_ID`, `COS_SECRET_KEY`, `COS_REGION`, and `COS_CDN_DOMAINS` are obsolete and unused at runtime.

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
- **Entry point**: `server/src/index.ts` - Fastify app with CORS, multipart (1GB file limit), static serving of `server/src/assets` at `/static/`, and SPA static when built
- **Routes**: Plugin-based modules in `server/src/routes/`, each registered with a prefix:
  - `format.ts` → `/json` prefix: JSON format, Base64 encode/decode, timestamp
  - `tencentCos.ts` → `/tencentCos` prefix: COS bucket/object operations + account CRUD (encrypted in vault)
  - `cosAccountStore.ts` - encrypted COS account persistence (secretId/secretKey/customDomain per account)
  - `iconfont.ts` → `/iconfont` prefix: SVG upload → iconfont zip / CSS preview; `POST /text-to-svg` text → path SVG
  - `documentViewer.ts` → `/documentViewer` prefix: `POST /doc-to-html` legacy `.doc` → HTML preview
  - `vault.ts` → `/vault` prefix: user-key lifecycle (set/unlock/modify/reset/wipe) + cipher CRUD; SQLite at `.sqlite/app-store.db` (`app_config`, `cipher_store`)
- **Utils**: `server/src/utils/svgToIconfont.ts` - core pipeline (svgicons2svgfont → ttf → woff/woff2)
- **Utils**: `server/src/utils/textToSvg.ts` - opentype.js text → path SVG
- **Fonts**: `server/src/assets/fonts/` - bundled TTF/OTF for Text→SVG; also HTTP `http://localhost:3000/assets/fonts/<filename>` when server runs
- **Response pattern**: `Result<T>` class (`server/src/entity/Result.ts`) wraps API responses with `code`, `message`, `result` fields

### Client (`client/`)
- **Tech**: React 19 + Vite 8 + Ant Design 6 + react-router-dom 7
- **Theme**: Dark mode via `theme.darkAlgorithm` in ConfigProvider. Custom dark colors in `App.css`: background `#141414`, card background `#1f1f1f`, border `#303030`
- **UI Components**: Always use Ant Design components (Typography.Text, Button, Input, etc.) instead of native HTML elements (label, button, input) for consistent theming
- **tsconfig**: Separate `client/tsconfig.json` with strict linting (noUnusedLocals, noUnusedParameters). Root tsconfig excludes `client/` directory
- **Structure**:
  - `client/src/main.tsx` - Entry point with router setup
  - `client/src/pages/` - Route components (HomePage, JsonToolsPage, TencentCosPage, IconfontPage)
  - `client/src/http/` - Axios instances and API modules

### Development Flow
- Server runs on port 3000 with nodemon + tsx for hot reload
- Client (Vite) runs on port 5173; connects directly to `http://localhost:3000` for API calls (no Vite proxy)
- Dev mode does **not** require `server/src/assets/html/dist`; static files are only registered when that directory exists
- Production: run `npm run build` first, then `npm start` — server serves `server/src/assets/html/dist` with SPA fallback (JS/CSS under `/bundled/`)
- If port 3000 is in use: `lsof -i :3000` then `kill <PID>`, or `PORT=3001 npm run dev:server`

## Adding New Tools

1. Create route module in `server/src/routes/newTool.ts` exporting `async function newToolRoutes(fastify: FastifyInstance)`
2. Register route in `server/src/index.ts`: `await fastify.register(newToolRoutes, {prefix: "/newTool"})`
3. Create page component in `client/src/pages/NewToolPage.tsx`
4. Add route in `client/src/main.tsx` and link in `client/src/pages/HomePage.tsx` menuItems