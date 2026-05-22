# SVG 图标目录

将单色 SVG 放在此目录，通过 CLI 生成 iconfont：

```bash
npm run iconfont -- -i ./icons -o ./dist/iconfont
```

## SVG 规范

- 仅使用 `path` + `fill`，避免渐变、`stroke`
- 建议 `viewBox="0 0 1024 1024"`
- 文件名即图标名（如 `home.svg` → `.icon-home`）
