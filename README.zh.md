# GitHub 雷达（dsh-github-radar）

DeepSeek Harness 插件：在**右侧栏**开一个面板，根据你当前会话在聊什么，确认搜索后从 GitHub 推荐最多 5 个相关的开源项目（默认设置），用**中文**告诉你「这是什么」「为什么推荐」「怎么装」。

![icon](icon.svg)

![右栏里的 GitHub 雷达面板](assets/screenshot-panel.png)

## 截图

上面是面板本体；`assets/screenshot-start.png` 是它在开始页里的入口。两张图都在
[`screenshots.json`](screenshots.json) 里按顺序声明，市场详情页会照这个顺序展示。

## 它解决什么

遇到报错、想找一个现成的库、想知道某个领域有什么好项目——现在得自己切浏览器、想关键词、翻搜索页。
这个面板把这一步变成「抬眼一看」：在右栏检查查询词、搜索项目和查看推荐理由。

- **被动出现**：不改你的对话，不给模型加工具，也不往 systemPrompt 里塞东西。
- **中文优先**：卡片正文是中文一句话摘要（模板生成，可选用模型润色并带「AI」角标），英文原文折叠显示为灰色小字。
- **为什么推荐**：每张卡片都写明来源——例如「因为你在会话里提到『爬虫』」。
- **克制**：只读取最近 3 条用户消息，抽出最多 5 个关键词和 1 行报错；原始聊天内容不出本机进程。

## 安装

**从插件市场装**（搜索 `github-radar`）：打开 *设置 → 插件*，找到 **GitHub 雷达**，安装即可。

**从 GitHub 装**（不需要 npm，构建产物已随仓库提交）：

```bash
cd ~/.dsh/profiles/<你的 profile>
pnpm add github:nosleep00/dsh-github-radar
```

**从源码装**（自己改代码时）：

```bash
cd ~/.dsh/profiles/<你的 profile>
pnpm add link:/绝对路径/到这个仓库
```

然后在 `package.json` 的 `dsh.profile.bundles` 里加上包名：

```json
{
  "dsh": {
    "profile": {
      "bundles": ["...", "dsh-github-radar"]
    }
  }
}
```

重启 DSH（或在插件管理里启用）后，右栏会多出一个「GitHub 雷达」标签。

## 用法

1. 打开会话和右栏雷达，核对「当前信号」和下面的查询列表，点击「确认搜索 GitHub」。修改关键词或设置后，先检查新预览。
2. 卡片出现后：`↗ 打开` 在右栏内置浏览器里打开仓库；`⧉ 复制装法` 复制安装命令；`不感兴趣` 30 天内不再出现。
3. `⟳` 更新预览，自动模式会换一批。`⚙` 打开设置。

## 设置

| 项 | 说明 |
| --- | --- |
| GitHub 只读令牌 | 可选。匿名搜索限速 10 次/分钟，配令牌后 30 次/分钟。只需 `public_repo` 以内的只读权限 |
| AI 摘要 | 默认开启。用当前会话的模型把英文描述改写成一句中文；失败逐条回退模板 |
| 只看中文项目 | 默认关闭。按 topic / 中文描述占比筛选，会牺牲召回 |
| 允许联网 | 关掉后停止 GitHub 搜索、令牌连接测试、自动重试和 AI 摘要，仅回放本地缓存 |
| 搜索前确认 | 默认开启，升级时保留原联网开关。关闭确认后自动搜索词表内的技术概念，手动加入的未知词仍需确认 |
| 语言偏好 | 多选，命中会加分 |
| 最低星数 / 卡片数 | 默认 30 星 / 5 张 |
| 代理地址 | 走 `undici` 的 `ProxyAgent`，例如 `http://127.0.0.1:8080` |

## 数据与隐私

- 启动插件不预热会话。面板绑定会话后本地读取最近最多三条有效用户消息。自动查询仅使用技术词表、报错类别和筛选条件。报错原文不参与搜索。未知名称可能被忽略，手动补词前请检查是否包含内部信息。词表不能判断一个公开技术名在你的上下文中是否敏感。
- 确认模式仅搜索预览列表中的查询，重试可能重复同一查询。自动模式在结果为空时可能降低星数要求。普通搜索每轮最多三次请求，热门翻页独立计数。关闭联网会取消尚未发出的请求，已发送的内容无法撤回。
- AI 摘要使用当前会话模型，仅传入仓库公开字段。关闭摘要或联网后不再启动模型请求。点击打开仓库和用户自行发送对话由宿主管理。
- 本地目录为 `$DSH_HOME/plugin-data/dsh-github-radar/`。设置中「清除本地数据」需再次点击确认，将清空所有会话的 `cache.json`（最多 40 批推荐）、`feedback.json`（点击和屏蔽）、`summaries.json`（摘要）、`signals.json`（会话 ID、手动关键词和最多 200 字符的报错）。自动模式下再次打开面板可生成新缓存。
- 清理保留 profile 设置和诊断文件。新请求日志仅记录路由、时间、状态和错误类别，不含会话参数。旧日志可能含会话信息，彻底重置本地数据可停用插件后删除上述插件目录，令牌需在设置中另行清除。

## 开发

```bash
pnpm install
pnpm typecheck     # tsc --noEmit
pnpm test          # Vitest 单元及模拟宿主测试
pnpm build         # tsc -> dist/host/*.js
node scripts/probe-client.mjs
node scripts/probe-host.mjs --offline
```

- 主机端是 TypeScript，编译到 `dist/host/`；客户端 `client/client.js` 是手写的 `__ModuleLoader__` 模块（只 require `react`），不参与打包。
- 端到端自检（真实 GitHub，不进 CI）：`node scripts/probe-host.mjs`。

目录：

```
src/host/      index（插件外壳 + /radar 路由）、engine（刷新状态机）、
               signals（会话→关键词）、query（查询构造）、github（限速客户端）、
               rank（排序与卡片）、zh（中文模板）、summarize（AI 摘要）、store（本地缓存）
client/        client.js（右栏面板 + 设置页）
locale/        zh-CN.json / en.json
test/          vitest 用例
docs/          执行方案、设计稿、执行进度
```

## 已知限制

- v1 是被动面板，没有 agent 工具；模型不会主动「推荐仓库」。
- 「只看中文项目」依赖 topic 与描述语言，覆盖不全。
- AI 摘要需要宿主提供 `llm` 服务；没有时自动只显示模板摘要。

## 许可证

GPL-3.0-only —— 见 [LICENSE](LICENSE)。仓库内 LICENSE 是 GNU GPL 第 3 版的完整原文，
SPDX 标识符为 `GPL-3.0-only`。

Copyright (C) 2026 dsh-github-radar contributors。
