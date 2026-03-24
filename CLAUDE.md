# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

A Node.js tools web application with a Fastify backend and React frontend. Provides utilities for JSON formatting, Base64 encoding/decoding, and Unix timestamp conversion.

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

# Lint client
cd client && npm run lint
```

## Architecture

- **Server** (`server/src/`): Fastify backend using TypeScript with tsx runtime
  - Entry point: `server/src/index.ts`
  - Routes: `server/src/routes/` - plugin-based route modules registered with `/api` prefix
  - Serves client static files in production with SPA fallback

- **Client** (`client/`): React 19 + Vite 8 frontend
  - Single-page app with tabbed interface for different tools
  - API calls go to `http://localhost:3000/api`

- **Development**: Uses nodemon for server hot reload and concurrently to run both processes

## Adding New Tools

1. Add route handler(s) in `server/src/routes/format.ts` (or create a new route file)
2. Register the route in `server/src/index.ts` if creating a new route file
3. Add corresponding UI tab and handlers in `client/src/App.tsx`