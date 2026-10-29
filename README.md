<!-- provenance: drafted-by=dsh/deepseek-flash  reviewed-by=（待填）
     verified-against=本机 2026-10-26：lib/share.mjs 作为模块 import 返回 {html,turns,items}；
                      工具 share_session 在 mock ctx 下注册并执行成功（test/smoke.mjs） -->
# dsh-session-share

> **出处**：2026-10-26 从 `plugins\待开发\dsh-session-share\`（立项 + 原型 `session-share.mjs`）起包。
> **是什么**：把任意 DSH 会话导出成**自包含单文件 HTML 分享页**；页面里按轮、按内容（发言 / 思考 / 工具 / 回答）勾选，再点「导出所选」下载成品。发给**不装 DSH 的人**也能直接双击打开。
> **状态**：0.1.0，宿主半部 + agent 工具已跑通；**尚未发布 npm / 未装进 profile**。
> **处置**：保留 —— 待装机验证后登记 `plugins\README.md` 与 `DIRS.md`。
> **关联**：原型与立项见 `plugins\待开发\dsh-session-share\README.md`；同目录 CLI 说明见下。

## 和网页端 DeepSeek 分享的区别

| | 网页端 | 本插件 |
|---|---|---|
| 分享物 | 链接（服务器托管） | 单文件 HTML（离线可看） |
| 选择粒度 | 整段对话 | 按轮 + 按类（发言/思考/工具/回答） |
| 隐私 | 内容在服务端 | 只在本机生成，不发任何请求 |

## 安装（本地开发态）

```powershell
cd D:\dsh\plugins\dsh-session-share
# profile 里 link 本目录后重启 DSH：
#   ~/.dsh/profiles/desktop/package.json → dependencies 加 "dsh-session-share": "link:D:/dsh/plugins/dsh-session-share"
#   dsh.profile.bundles 加 "dsh-session-share"，再 pnpm install
```

## 用法

对 agent 说 **「分享会话」**（或「把这通对话导成分享页」），它会调用 `share_session`：

1. 在 `~/.dsh/session-share/` 生成预览页并自动用浏览器打开
2. 页面顶部：每轮一行；轮下面四个勾选框（该轮没有的类不显示）
3. 勾选后点 **「导出所选」** → 浏览器下载成品 HTML（成品里没有选择面板）
4. 把这个文件发出去即可

工具参数（agent 用）：`session` / `out` / `title` / `include_reasoning` / `include_tools` / `open`。

## CLI（同一份渲染核心，可单独跑）

```powershell
node lib\share.mjs --out D:\x.html            # 默认取 DSH_SESSION_ID
node lib\share.mjs --session 378c4307 --out D:\x.html
node lib\share.mjs --no-picker --out D:\x.html   # 直接出成品，不带选择面板
```

## 边界（诚实记账）

- **只出文件，不发链接**：本机没有托管面；对方要能打开，必须拿到这个 HTML。
- **内容含本机路径**：会话里有 cwd、工具参数（可能含路径/命令）。发前自己看一眼。
- **没有脱敏**：不像 `dsh-plugin-session-export` 那样自动掩码 token。分享前自查。
- **思考/工具默认带**：不想要就 `include_reasoning: false` / `include_tools: false`。
- **图片**：走附件库内嵌（单张超 700KB 会缩，总预算 8MB）；超预算留占位框。
- **0.1.0 没有客户端按钮**：入口是 agent 工具（说「分享会话」）。按钮版留 0.2。

## 开发

```powershell
node --check lib\index.js
node --check lib\share.mjs
node test\smoke.mjs      # 模块模式 + mock ctx 注册 + 工具真实执行（写到 %TEMP%，不弹浏览器）
```
