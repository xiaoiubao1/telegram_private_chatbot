# Telegram 验证图片素材（Workers Static Assets）

图片已经随仓库保存在 `public/assets/verify/`，部署 Worker 时 Cloudflare 会一起上传和托管。无需 R2、独立图片域名或 `VERIFY_IMAGE_BASE_URL` 环境变量。

## 目录

- `public/assets/verify/food/`：18 张食物 SVG
- `public/assets/verify/objects/`：18 张日常物品 SVG
- `public/assets/verify/animals/`：12 张动物 SVG
- `public/assets/verify/vehicles/`：12 张交通工具 SVG
- `public/assets/verify/furniture/`：12 张家具 SVG
- `assets/verify/manifest.json`：72 个素材文件清单

Worker 自动使用当前 Worker 域名下的 `/assets/verify/` 路径，例如：

`https://你的-worker域名/assets/verify/food/apple-001.svg`

## 部署配置

仓库根目录的 `wrangler.jsonc` 已配置：

- Worker 入口：`worker.js`
- 静态资源目录：`./public`
- 静态资源绑定：`ASSETS`

Cloudflare Git 集成需要识别并使用仓库中的 Wrangler 配置。若你目前是通过 Dashboard 的代码编辑器手动粘贴 `worker.js` 部署，单独粘贴 Worker 代码不会上传 `public/` 图片目录；请改用 Git 集成部署，或在本地克隆仓库后使用 Wrangler CLI。

## 使用 Wrangler CLI 部署

先安装 Node.js，然后在仓库根目录执行：

```bash
npm install -D wrangler
npx wrangler login
npx wrangler deploy
```

如果已有线上 Worker 名称不是 `telegram-private-chatbot`，先把 `wrangler.jsonc` 中的 `name` 改成当前 Worker 名称，避免误部署到另一个 Worker。

## 验证图片是否上传成功

部署完成后，在浏览器打开：

- `https://你的-worker域名/assets/verify/food/apple-001.svg`
- `https://你的-worker域名/assets/verify/objects/watch-001.svg`

能显示图片即表示静态资源可用。之后再在机器人管理员面板启用「验证：图片识别」。

## 更换素材

保持文件路径和文件名不变，替换对应 SVG；新增素材时，还需同步更新 `worker.js` 的题库与本清单。图片内容不会包含题目答案文字。
