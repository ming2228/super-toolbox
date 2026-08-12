# LAN Share list actions & folder zip download

Date: 2026-08-12  
Status: approved for implementation planning  
Scope: `/share/:project` browse UI + `/localFiles` download / zip-job APIs

## Goal

Stop opening play/download on bare row clicks. Use explicit action buttons by file type. Folder download packs a zip asynchronously (with progress), then transfers the archive and deletes the temp file afterward.

## Decisions (from brainstorming)

| Topic | Choice |
|-------|--------|
| Folder row click | Still navigates into the folder; Download is a separate button |
| Image View | In-page lightbox / modal preview |
| Video Play | Modal with existing Plyr player (remove top-of-page inline player) |
| Direct file URL | Same as list: metadata + buttons only; no auto play/download |
| Folder zip UX | Async job with progress, then download link; delete zip after transfer |
| Overall approach | Action column + short-lived in-memory zip jobs (Approach 1) |

## §1 List interaction & classification

### Row click

- **Directory:** navigate into folder (breadcrumb behavior unchanged).
- **File:** no play/download on row click.
- Action button clicks must `stopPropagation`.

### Action column

| Entry type | Buttons |
|------------|---------|
| Video (`isVideo`, existing) | Play, Download |
| Image (new `isImage` by extension) | View, Download |
| Other file | Download |
| Directory | Download |

### Single-file deep link

When browse resolves `type === "file"`:

- Do **not** auto-`setPlaying` or auto-open download.
- Show name/size (and existing metadata as useful) plus the same button set.

### Out of scope this round

- Recent-play list buttonization (keep current navigate-to-path behavior).

## §2 Play / View modals

### Video Play

- Open Ant Design `Modal` (or equivalent) embedding existing `PlyrPlayer`.
- Keep `playbackUrl` / remux behavior as today.
- On close: stop playback and unmount player so streaming stops.
- Remove the list page’s top embedded player region; playback only via modal.

### Image View

- In-page lightbox (Ant Design `Image` preview or Modal + `<img>`).
- Source: existing `fileUrl` for inline display (not forced attachment).
- Close only; no multi-image gallery / prev-next (YAGNI).

### Mutual exclusion

At most one video modal or one image lightbox at a time; opening a new one closes the previous.

## §3 Download & folder zip jobs

### Single-file Download

- Dedicated route: `GET /localFiles/download/:project/*` (do not overload browse/preview path with query flags).
- Response: `Content-Disposition: attachment` using existing file streaming (`sendFile` / Range support may remain).
- Frontend: trigger via navigation / `<a download>` without opening a preview tab.

### Directory Download — async zip job

Uses existing dependency `archiver` (already used elsewhere, e.g. iconfont export).

1. **`POST /localFiles/zip-jobs`**  
   Body: `{ project, path }`  
   - Resolve via existing `resolveProjectLocation`; must be a directory inside configured project folders.  
   - Return `{ jobId }`.  
   - Background: write zip under `os.tmpdir()` (prefix e.g. `lan-share-zip-`).

2. **`GET /localFiles/zip-jobs/:jobId`**  
   Status payload:  
   `{ status: "pending" | "running" | "ready" | "error", progress?, error?, filename? }`  
   - `progress`: bytes written and/or files processed (exact % optional).

3. **`GET /localFiles/zip-jobs/:jobId/file`** (only when `ready`)  
   - Stream zip as attachment.  
   - **After stream completes or client disconnects:** delete temp zip; remove job from the in-memory table.

**Frontend flow:** create job → poll (~500ms–1s) → on `ready` navigate to file URL; show “打包中…” on the control.

### Cleanup & guards

- Timed cleanup for `ready` archives never downloaded (e.g. 30 minutes).
- Failed jobs: delete partial zip; expose `error`.
- Repeat click on same directory: prefer reuse of non-expired `pending` / `running` / `ready` job.
- Path must stay within project roots (same security model as browse).

### List API tweak

- Directory listing and single-file JSON include `isImage` (extension-based) for the action column.

## §4 Errors & testing

### Errors

- Missing / out-of-project path → 404/400; frontend `message.error`.
- Zip failure (disk, permissions) → job `error`; user can retry.
- Expired/missing job on download → prompt to pack again.
- Leave page while packing: server may keep running; reuse non-expired job or create new on next click.
- Media modal load failure: message / in-modal error; list remains usable.

### Tests

- `isImage` / action branching (unit or small pure helpers).
- Zip job lifecycle: create → ready → download deletes temp file; failure cleans residue.
- Path escape rejected.
- Regression: directory row still navigates; file row does not auto play/download.

### Explicit non-goals

- Image gallery prev/next.
- Zip encryption / compression-level UI.
- Recent list action buttons.
- Durable zip jobs across process restart (memory jobs may be lost; user clicks Download again).

## Primary touchpoints

- `client/src/pages/LanShareBrowsePage.tsx` — table actions, modals, zip poll UI.
- `client/src/http/localFiles.ts` — `isImage`, download URL helpers, zip-job client API.
- `server/src/routes/localFiles.ts` — `isImage` on list/file JSON, download route, zip-job routes.
- New small server helper module for zip job store/worker (keep `localFiles.ts` from growing further) is preferred when implementing.

## Success criteria

1. File rows never auto-play or auto-download; actions are button-driven.  
2. Video plays in a modal; images preview in a lightbox; both have Download.  
3. Folders still open on row click; folder Download uses async zip + progress then download; temp zip removed after transfer (or TTL).  
4. Deep links to files show buttons only.
