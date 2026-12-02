# 🤖 Telegram Private Chatbot (v5.3) 

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/jikssha/telegram_private_chatbot)
![GitHub stars](https://img.shields.io/github/stars/jikssha/telegram_private_chatbot?style=social)
![License](https://img.shields.io/badge/License-MIT-blue.svg)
[![Telegram](https://img.shields.io/badge/Telegram-DM-blue?style=social&logo=telegram)](https://t.me/vaghr_wegram_bot)
[🇺🇸 English](README_EN.md) | [🇨🇳 简体中文](README.md)

**Telegram Private Chatbot** 是一个基于 **Cloudflare Workers** 的高性能 Telegram 双向私聊机器人。它专为解决 Telegram 上的垃圾广告骚扰而生，拥有 0 延迟的本地人机验证系统、强大的管理员指令集以及无缝的消息转发体验。

无需购买服务器，利用 Cloudflare 强大的边缘计算网络，即可免费部署一套企业级的客户服务系统。

---

<details>
<summary>📢 <b>v5.1 版本重要更新公告 (2026-01-05)</b></summary>
   
### 主要修复：
- **自动话题修复**：被删除话题用户不再转发到 General，会自动新建话题。
- **话题无限循环修复**：针对创建失败添加重试机制，最多重试 3 次。
- **消息路由规范化**：修复字符串与数字混用问题，统一规范化为 String 类型。
- **并发验证加固**：添加验证锁机制，彻底杜绝并发绕过漏洞。
- **数据读取保护**：实现 `safeGetJSON()` 安全读取机制，防止 KV 数据损坏导致崩溃。
- **验证系统重构**：改用索引方案，完全避免按钮回调截断问题，100% 可用。
   
### 更新功能：
**批量清理工具**：/cleanup  # 扫描并清理已删除话题的用户数据

### ⚠️ 更新指南：
Fork用户可直接点击sync 更新同步，自动更新
手动部署用户复制worker.js代码到worker,重新部署一次
</details>

---

## 📑 目录 (Table of Contents)

* [✨ 核心特性](#-核心特性)
* [🛠️ 管理员指令](#-管理员指令)
* [🚀 部署教程](#-部署教程)
    * [方法一：GitHub 一键连接 (推荐)](#方法一github-一键连接部署-推荐-)
    * [方法二：手动复制部署](#方法二手动复制部署-简单直接)
    * [最后一步：激活 Webhook](#最后一步激活-webhook-至关重要)
* [❓ 常见问题 (FAQ)](#-常见问题-faq)
* [📈 Star History](#-star-history)

---

## ✨ 核心特性

v4.0 版本移除了所有不稳定的外部 API 依赖，专注于**极致的速度**与**绝对的稳定性**。

| 特性 | 描述 |
| :--- | :--- |
| **⚡ 0 延迟验证** | 采用**本地精选常识题库**。秒开秒验，彻底告别网络超时与接口报错，验证成功率 100%。 |
| **🌐 网页验证** | 用户通过 Telegram 按钮打开 Worker 验证页，完成随机题目后自动恢复私聊。 |
| **🛡️ 智能防骚扰** | 验证通过后最多 **30 天有效**；连续 **24 小时没有消息**，用户下次发消息时需要重新验证。管理员也可手动重置验证。 |
| **💬 话题群组管理** | 利用 **Telegram Forum Topics** 功能，自动为每位私聊用户创建一个独立的话题，消息隔离，管理井井有条。 |
| **👮 隐形指令系统** | 自动**拦截**用户端发送的 `/` 开头指令，防止普通用户骚扰管理员。管理指令仅在管理员群组内生效。 |
| **🔒 权限控制** | 强大的指令集：支持 **封禁 (/ban)**、**解封 (/unban)**、**结单 (/close)** 和 **永久信任 (/trust)** 等操作。 |
| **☁️ Serverless** | 完全基于 Cloudflare Workers 运行。**0 成本**、无需服务器、无需运维、抗高并发。 |
| **📸 多媒体支持** | 完美支持文本、图片、视频、文件等多种消息格式的双向转发，不丢失任何细节。 |

---

## 🌐 网页验证与访问信息

用户首次私聊时，机器人会发送网页验证链接。网页验证通过后，机器人恢复消息转发，并将本次访问的安全审计信息发送到管理员群组。

审计信息包括：Cloudflare 提供的客户端 IP、国家/地区/城市、ASN/网络组织、时区、浏览器 User-Agent、浏览器语言、Telegram UID/昵称/用户名及验证时间。验证页面会在提交前向用户说明收集范围和用途；不请求 GPS，不读取设备文件。审计记录保存在 KV 中，默认保留 30 天。

网页验证入口与 Telegram Webhook 使用同一个 Worker 域名，无需新增路由或额外环境变量。请确保 `SUPERGROUP_ID` 对应的群组仅供管理员使用，因为验证报告会发送到该群组。

---

## 🛠️ 管理员指令

> **注意**：群组管理指令在管理员群组内使用；已配置在 `ADMIN_IDS` 中的管理员也可以直接私聊机器人，使用下方「私聊管理指令」。普通用户在私聊窗口发送管理指令不会获得管理权限。

### 管理员私聊管理

在 Cloudflare Worker 环境变量中配置 `ADMIN_IDS`，填写管理员 Telegram 数字 ID；多个 ID 可用英文逗号分隔。管理员私聊机器人后发送 `/admin`，即可打开按钮式可视化管理菜单。新增过滤设置（链接过滤默认关闭、关键词过滤默认关闭，违规处理默认通知管理员并继续转发）、关键词维护、域名规则维护、运行统计、管理员日志和 CSV 用户导出。点击对应按钮并按提示输入 UID、关键词或域名即可；待输入操作 5 分钟后自动过期。链接过滤支持关闭、全部拦截、黑名单和白名单模式；黑白名单域名通过“添加域名规则/删除域名规则”维护。也可以继续使用以下文字指令：

| 私聊指令 | 作用 |
| :--- | :--- |
| `/admin` | 显示私聊管理面板帮助 |
| `/info UID` | 查询指定用户的验证、封禁及话题信息；如有审计记录，也会显示最近验证信息 |
| `/verifyreset UID` | 清除指定用户的验证状态，下次发消息时重新验证 |
| `/trust UID` | 将指定用户设为永久信任 |
| `/ban UID` | 封禁指定用户 |
| `/unban UID` | 解封指定用户 |
| `/cleanup` | 启动全局清理，清理报告发送到管理群 General |

将 `UID` 替换为目标用户的 Telegram 数字 ID。私聊管理操作会记录在 Worker 日志中。

| 指令 | 作用 | 适用场景 |
| :--- | :--- | :--- |
| `/close` | **强制关闭对话**<br>机器人会提示用户对话已结束，并拒收新消息。 | 工单处理完成，礼貌结束咨询。 |
| `/open` | **重新开启对话**<br>恢复对该用户的消息转发。 | 误操作关闭，或用户需再次联系。 |
| `/ban` | **封禁用户**<br>机器人将完全无视该用户的所有消息（无提示）。 | 遇到恶意刷屏、广告机器人。 |
| `/unban` | **解封用户**<br>恢复该用户的正常通讯权限。 | 给予改过自新的机会。 |
| `/trust` | **永久信任**<br>该用户将永久免除人机验证（永不过期）。 | 熟人、VIP 客户、长期合作伙伴。 |
| `/reset`、`/verifyreset` | **重置验证**<br>清除当前话题用户的验证状态和活跃时间，下次发消息时必须重新验证。 | 测试验证流程，或怀疑账号被盗。 |
| `/info` | **查看信息**<br>显示当前用户的 UID、话题 ID 和链接。 | 查询用户资料。 |
| `/help` | **指令帮助**<br>显示管理员可用指令及说明。 | 忘记指令时查看帮助。 |
| `/panel` | **公共管理入口**<br>在 General 中创建或打开独立的「机器人管理」话题，并显示指令帮助。 | 集中查看管理指令和执行全局清理。 |
| `/cleanup` | **批量清理**<br>扫描并清理已删除话题的用户数据。 | 清理失效用户。 |

---

## 🚀 部署教程

### 前置准备
1.  **Telegram Bot**：找 [@BotFather](https://t.me/BotFather) 申请一个机器人，获取 `Token`。
    * *重要设置*：在 BotFather 中关闭 **Group Privacy** (`/mybots` > Settings > Group Privacy > Turn off)。
2.  **管理员群组**：创建一个 Telegram 群组，并**开启话题功能 (Topics)**。
    * 将机器人拉入群组，并设为**管理员**（给予管理话题权限）。
    * 获取群组 ID（通常以 `-100` 开头）。
     ``获取 SUPERGROUP_ID 小技巧：
在 Telegram 桌面端右键群内任意消息，复制消息链接；链接里会有一段 -100xxxxxxxxxx 或 xxxxxxxxxx；若只看到纯数字 xxxxxxxxxx，在前面加上 -100，就是完整的 SUPERGROUP_ID（私密频道/群组同理）。``

### 方法一：GitHub 一键连接部署 (推荐 ★)

这是最简单的自动化部署方式，当您更新 GitHub 仓库时，Cloudflare 会自动重新部署您的 Worker。

1.  **Fork 本仓库** 到您的 GitHub 账户。
2.  登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)。
3.  导航到 **Workers & Pages** -> **Create Application**。
4.  点击 **Connect to Git** 标签页。
5.  授权 Cloudflare 访问您的 GitHub，并选择您刚才 Fork 的 `telegram_private_chatbot` 仓库。
6.  **配置部署设置**：
    * 项目名称：`telegram-private-chatbot` (或任意名称)。
    * 生产分支：通常是 `main` 或 `master`。
    * 其余保持默认，点击 **Save and Deploy**。
7.  **⚠️ 关键步骤：绑定数据库与变量**
    * 部署完成后，进入该 Worker 的 **Settings** -> **Variables** 页面。
    * **绑定 KV 数据库** (必须)：
        * 在 Cloudflare 左侧菜单 **KV** 中创建一个新的 Namespace（例如叫 `TOPIC_MAP`）。
        * 回到 Worker 的 Variables 页面，向下滚动到 **KV Namespace Bindings**。
        * 点击 **Add binding**，变量名填写 `TOPIC_MAP` (必须全大写)，Namespace 选择刚才创建的那个。
    * **添加环境变量**：
        * `BOT_TOKEN`: 你的机器人 Token。
        * `SUPERGROUP_ID`: 你的群组 ID (例如 -100123...)。
8.  **最后一步**：配置完成后，点击页面顶部的 **Deployments** 标签，找到最新的部署记录，点击右侧的 **Retry deployment** (重新部署)，让变量生效。

### 方法二：手动复制部署 (简单直接)

如果您不想关联 GitHub，可以直接复制代码。

1.  登录 [Cloudflare Dashboard](https://dash.cloudflare.com/)。
2.  进入 **Workers & Pages** -> **Create Application** -> **Create Worker** ，选择从`hello world`开始。
3.  命名你的 Worker，点击 **Deploy**。
4.  点击 **Edit code**，将本项目 `worker.js` 的所有代码复制粘贴进去，覆盖原代码。
5.  点击右上角 **Deploy** 保存。
6.  **配置 KV 与变量**：
    * 去 **Settings** -> **Variables**。
    * 添加 KV 绑定：Variable name 填 `TOPIC_MAP`，并绑定一个 KV 数据库。
    * 添加环境变量：`BOT_TOKEN` 和 `SUPERGROUP_ID`。
    * 点击 **Save and Deploy**。

---

### 图片识别验证素材：Workers Static Assets

图片识别模式使用随 Worker 一起部署的静态 SVG 图片，不需要 R2、独立图片域名或额外计费订阅。

1. 仓库中的图片位于 `public/assets/verify/`，包含食物、日常物品、动物、交通工具和家具五类图片，共 72 张。
2. 根目录 `wrangler.toml` 已配置 `main = "worker.js"`、`[[kv_namespaces]]`（TOPIC_MAP）和 `[assets] directory = "./public"`。
3. Worker 会自动从自身域名的 `/assets/verify/` 路径加载图片，无需添加 `VERIFY_IMAGE_BASE_URL` 环境变量。
4. 推荐通过 Cloudflare Workers Git 集成部署本仓库；也可在仓库根目录使用 `npx wrangler deploy`。
5. 部署后测试 `https://你的-worker域名/assets/verify/food/apple-001.svg` 和 `https://你的-worker域名/assets/verify/objects/watch-001.svg`，确认图片能正常显示，再启用「验证：图片识别」。

注意：仅在 Dashboard 代码编辑器里粘贴 `worker.js` 不会上传 `public/` 目录中的静态文件。若当前使用手动粘贴部署，请改用 Git 集成或 Wrangler CLI。详细步骤见 [Workers 静态图片部署说明](assets/verify/README.md)。

### 最后一步：激活 Webhook (至关重要)

无论使用哪种部署方式，最后都需要手动告诉 Telegram 你的 Worker 地址。请在浏览器中**严格按顺序**访问以下 URL：

 **设置新 Webhook**：
    ```
   (https://api.telegram.org/bot)<YOUR_TOKEN>/setWebhook?url=<YOUR_WORKER_URL>
    ```
    *将 `<YOUR_TOKEN>` 替换为机器人 Token，`<YOUR_WORKER_URL>` 替换为 Worker 的完整域名或者你绑定的自定义的域名 (如 `https://xxx.workers.dev`)。*
    
 *举例：https://api.telegram.org/bot1234:HUSH2GW/setWebhook?url=https://1234.workers.dev* `<YOUR_TOKEN>前面的bot别删了`

如果返回 `{"ok":true, "result":true, "description":"Webhook was set"}`，即表示部署成功！

---

## ❓ 常见问题 (FAQ)

**Q1: 为什么点击验证按钮没有反应？**
A: 请检查 Webhook 是否正确设置。必须确保 Telegram 允许发送 `callback_query` 事件。请务必执行上述“最后一步”中的重置操作。

**Q2: 为什么机器人无法在群里创建话题？**
A: 请确保：1. 群组 ID 正确（-100开头）；2. 群组已开启 Topics 功能；3. 机器人是群管理员且拥有 "Manage Topics" 权限。

**Q3: 为什么人机验证能通过收不到转发的消息？**
A: 请仔细检查所有变量名称和id是否准确，删除webhook再重新激活。
 `(https://api.telegram.org/bot)<YOUR_TOKEN>/deleteWebhook?drop_pending_updates=true` 
  
  如果依然无法正常转发消息，尝试完成所有步骤后，最后再添加bot的管理员权限。
  
**Q4: 为什么webhook设置失败？**
A: 如果你设置了自定义域名不成功，Webhook 改回 workers.dev 域名再尝试。这种情况是你域名解析失败或者网络环境阻断造成的
 
---

## 🔒 安全说明

> [!IMPORTANT]
> 请妥善保管您的 Bot API Token ，不要泄露，这些信息关系到您服务的安全性。

---

## 📈 Star History

[![Star History Chart](https://api.star-history.com/svg?repos=jikssha/telegram_private_chatbot&type=date&legend=top-left)](https://www.star-history.com/#jikssha/telegram_private_chatbot&type=date&legend=top-left)

---
**如果这个项目对你有帮助，请给个 Star ⭐️ 吧！**


### 验证期间的静默 WebRTC 检测

验证网页保留原有人机验证界面，不增加检测结果、按钮或可见提示。页面加载后在后台尝试收集 WebRTC ICE 候选信息，包括浏览器是否支持 WebRTC、候选类型，以及浏览器实际暴露的公网/局域网候选 IP。检测结果暂存于 KV，使用验证 token 关联，10 分钟后过期；用户完成验证后随验证审计报告发送给管理员。

WebRTC 检测结果受浏览器、操作系统和网络策略影响；未发现候选 IP 不代表绝对没有泄漏。本功能不执行 DNS 泄漏检测，也不查询国内域名。
