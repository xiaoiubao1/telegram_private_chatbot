# Telegram 验证图片素材（Cloudflare R2）

本目录定义 Worker 图片验证模式所需的 R2 对象键。图片二进制文件需要上传到你自己的 R2 bucket；GitHub 仓库只保存清单和说明，不会自动把这些文件上传到 Cloudflare。

## R2 对象键

请在 R2 bucket 中创建以下对象（对象键大小写敏感）：

```
food/apple-001.webp
food/banana-001.webp
food/pizza-001.webp
food/carrot-001.webp
food/bread-001.webp
food/strawberry-001.webp
food/grapes-001.webp
food/watermelon-001.webp
food/egg-001.webp
food/broccoli-001.webp
objects/watch-001.webp
objects/phone-001.webp
objects/backpack-001.webp
objects/camera-001.webp
objects/book-001.webp
objects/headphones-001.webp
objects/mug-001.webp
objects/keyboard-001.webp
objects/glasses-001.webp
objects/umbrella-001.webp
```

## 图片要求

- 使用你拥有版权或已获授权的真实照片，不要直接复制不明来源的网络图片。
- 推荐 WebP，480×360 像素，单张不超过 150 KB。
- 主体清楚、背景简洁、每张图片只突出一个物品。
- 不要在图片中添加文字、标签、答案或水印。
- 各类图片的视觉风格、裁切比例尽量一致。

## 上传方式

安装并登录 Wrangler 后，将本地素材按上述目录摆放，执行：

```bash
wrangler r2 object put <BUCKET_NAME>/food/apple-001.webp --file=./food/apple-001.webp --content-type=image/webp
```

其余文件按清单逐个上传。也可以使用 Cloudflare Dashboard → R2 → 目标 bucket → Upload。

## Worker 配置

在 Worker → Settings → Variables 中新增：

- 变量名：`VERIFY_IMAGE_BASE_URL`
- 值：你的 R2 自定义域名及素材根路径，例如 `https://img.example.com/verify`

如果自定义域名根目录直接对应 bucket 根目录，则上传时对象键应为 `verify/food/apple-001.webp` 等，并将变量设置为 `https://img.example.com`。请确保 URL 路径与实际对象键完全一致。

保存后重新部署 Worker。图片验证模式会从该地址加载素材，不再访问 Unsplash。未配置变量或缺少对象时，图片验证无法正常出题；请先完成上传和连通性测试，再在管理员面板启用图片验证。

## 发布前检查

逐个在浏览器打开以下地址，确认返回图片而不是 XML/JSON 错误页：

- `https://你的图片域名/verify/food/apple-001.webp`
- `https://你的图片域名/verify/objects/watch-001.webp`

建议对图片设置较长的 Cache-Control（例如 public, max-age=31536000, immutable），图片更新时使用新文件名，避免缓存旧素材。
