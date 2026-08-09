### Task 5: Home page UI — layout + key modals

**Files:**
- Create: `client/src/http/vault.ts`
- Modify: `client/src/http/index.ts`
- Modify: `client/src/pages/HomePage.tsx`
- Modify: `client/src/App.css`

**Interfaces:**
- Produces client API mirroring Task 4
- UI states for header button:
  - `!userKeyEnabled` → label `设置密钥` → modal SetKey
  - `userKeyEnabled && !unlocked` → label `输入密钥` → modal Unlock (show wipe reset if `failCount >= 3`)
  - `userKeyEnabled && unlocked` → label `设置密钥` → modal Manage (修改密钥 / 重置密钥, both require old key first)

**Copy:**
- Unlock error: `密钥不正确`
- Wipe confirm title: `确认重置密钥？`
- Wipe confirm body: `重置后将删除全部已保存的加密账号密码等凭据，并恢复为设备默认加密。此操作不可恢复。若仍记得密钥，可取消后继续尝试输入。`
- Buttons: `取消` / `确认重置`

- [ ] **Step 1: Add `client/src/http/vault.ts` and export from `http/index.ts`**

Use `defaultInstance` / `apiUrl("/vault")` same as `client/src/http/redis.ts` pattern (no unlock token header).

- [ ] **Step 2: Restyle HomePage layout**

Structure:

```tsx
<div className="home-page">
  <header className="home-page-header">
    <div>
      <Title level={2} style={{margin: 0}}>Node Tools</Title>
      <Text type="secondary">工具集</Text>
    </div>
    <Button type="primary" onClick={openKeyModal}>{buttonLabel}</Button>
  </header>
  <div className="home-page-grid-scroll">
    <div className="home-page-grid">
      {menuItems.map(... tile Card ...)}
    </div>
  </div>
  {/* Modals: SetKey / Unlock / Manage */}
</div>
```

CSS (`App.css`):

```css
.home-page {
  height: 100vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 16px 20px 0;
  box-sizing: border-box;
}
.home-page-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  flex-shrink: 0;
  padding-bottom: 12px;
}
.home-page-grid-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding-bottom: 24px;
}
.home-page-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 12px;
}
.home-page-grid .ant-card {
  height: 100%;
}
```

On mount: `vault.getStatus()` → local state. After every successful key op, refresh status.

Modals use Ant Design `Modal` + `Form` + `Input.Password` + `InputNumber` + `Select` for unit. Manage modal: steps — enter old key, then choose 修改 (new+confirm → modify-key) or 重置为默认 (→ reset-to-default, **no** wipe Popconfirm). Unlock modal: after failCount≥3 show Danger `重置密钥` opening Popconfirm then `wipe-reset`.

- [ ] **Step 3: Manual UI check**

Run `npm run dev`. Verify: header fixed; grid scrolls; button labels flip across set → lock session (refresh page or call lock) → unlock; 3 bad unlocks reveal wipe; manage reset keeps a previously PUT cipher (use curl to seed if no UI for put yet).

- [ ] **Step 4: Commit**

```bash
git add client/src/http/vault.ts client/src/http/index.ts client/src/pages/HomePage.tsx client/src/App.css
git commit -m "$(cat <<'EOF'
feat(vault): home key controls and tool tile grid

EOF
)"
```

---

