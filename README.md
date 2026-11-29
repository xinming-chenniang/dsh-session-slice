<!-- provenance: drafted-by=dsh/deepseek-flash  reviewed-by=（待填）
     verified-against=本机 2026-10-26：lib/share.mjs 作为模块 import 返回 {html,turns,items}；
                      工具 share_session 在 mock ctx 下注册并执行成功（test/smoke.mjs） -->
# dsh-session-share

> **出处**：2026-10-26 从 `plugins\待开发\dsh-session-share\`（立项 + 原型 `session-share.mjs`）起包。
> **是什么**：① `share_session`：把任意 DSH 会话导出成**自包含单文件 HTML 分享页**（给人看：按轮、按内容勾选后导出成品）；
> ② `session_read`：把会话读成**纯文本**（给 agent 自己查历史用：不落盘、不弹浏览器，内容直接返回）。
> **状态**：0.2.0；2026-10-30 起已 `link:` 进 desktop profile；未发布 npm。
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

工具参数（share_session）：`session` / `out` / `title` / `include_reasoning` / `include_tools` / `open`。

## 用法（agent 读：给 agent 自己查历史）

`session_read` —— 把任意会话读成纯文本返回（**只读、不落盘、不弹浏览器**）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `session` | 当前会话 | 会话 id 或唯一前缀；跨工作区也能读 |
| `query` | 空 | 只保留包含该子串的条目（不分大小写），等价于先在会话里 grep |
| `include_tools` | true | 是否带工具调用与结果（参数/结果各截 240/400 字符） |
| `include_reasoning` | false | 是否带思考块 |
| `max_chars` | 30000 | 返回字符上限（≤200000）；超出会截断并提示 |

输出形态：`[用户] …` / `[思考] …` / `[助手] …` / `[工具] 名称 参数 → 结果`，块间空行；
开头三行是标题 / session id / 轮数与条目数（带过滤词时还会回显过滤条件）。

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
node test\smoke.mjs      # 模块模式 + toPlainText + mock ctx 注册 + 两个工具真实执行（写到 %TEMP%，不弹浏览器）
# 指定会话：SMOKE_SESSION=<id 前缀> node test\smoke.mjs
```

## 实测经验（坑）

- **模块模式必须跳过 argv 解析**（2026-11-08 实战）：`share_session` 在宿主进程里 `await import()` share.mjs，顶层若照常解析
  `process.argv.slice(2)`，拿到的是 **dsh 宿主自己的启动参数**；又因为调用方已预置 `__DSH_SHARE_OPTS__.session`，
  第一个宿主参数（runtimeDir）就被当成"多余参数" → `process.exit(2)` → **整个 dsh 宿主被杀**，桌面端弹
  "应用无法启动或已意外停止"。判据：宿主 stderr 出现 `多余的参数: …app.asar\dsh` + 崩溃日志 `host exited with 2`。
  修复：模块模式（`__DSH_SHARE_OPTS__ !== undefined`）不解析 argv，只有 CLI 模式读。
- **别用全局变量给模块传参**（2026-11-29 审计）：旧写法 `globalThis.__DSH_SHARE_OPTS__` 是进程级可变通道，两个 `share_session` 并发时后设的会盖掉先设的。现在把选项编进 `import('./share.mjs?opts=<JSON>')`，每个模块实例读自己的查询串；全局变量只留只读兜底。
- **agent 需要"读会话"时不要导出 HTML 再 grep**：HTML 带 CSS/JS、默认还会开浏览器；直接用 `session_read`（或同级
  `session_search` 工具，后者只覆盖当前工作区）。
