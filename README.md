# dsh-session-slice · 会话切片分享（默认脱敏）

> DSH 宿主插件（无界面）。把任意会话导出成**自包含单文件 HTML**：先按轮、再按内容类（发言 / 思考 / 工具 / 回答）勾选，再导出成品；
> 导出物默认走 **12 条确定性脱敏规则**，页头写明替换了多少处。另带 `session_read`，让 agent 只读地把会话读成纯文本。

## 和普通「导出整段对话」的区别

| | 一般导出 | 本插件 |
|---|---|---|
| 选择粒度 | 整段 / 单条消息 | **轮 × 内容类** 四象限勾选 |
| 隐私 | 自己看一遍再删 | **默认 12 条规则脱敏**，页头显示「已脱敏 N 处」 |
| 给 agent 读 | 导出 HTML 再 grep | **`session_read`**：纯文本、不落盘、可关键词过滤 |

## 行为

| 工具 | 做什么 |
|---|---|
| `share_session` | 生成**预览页**（浏览器打开）：每轮一行、轮内四类勾选框；点「导出所选」下载成品 HTML（成品里没有选择面板）。落点默认 `~/.dsh/session-share/<会话id>-<时间>.html` |
| `session_read` | 把会话读成纯文本直接返回：`[用户]` / `[思考]` / `[助手]` / `[工具] 名称 参数 → 结果`；支持 `query` 过滤、`max_chars` 预算；**不脱敏**（本机只读，agent 要查的 key 不能被抹掉） |

触发方式：对 agent 说「分享会话 / 把这通对话导成分享页 / 生成分享页」。

## 脱敏（默认开）

导出物（预览页与成品）在**出网之前**按 12 条规则替换；`session_read` 不脱敏。

| # | 规则 | 例 |
|---|---|---|
| 1 | 私钥整块 | `-----BEGIN … PRIVATE KEY-----` 整段移除 |
| 2-3 | 用户目录 | `C:\Users\<name>\…` / `/home/<name>/…` / `C:/Users/<name>/…`（含 JSON 转义的多反斜杠形态） |
| 4 | 密钥键值 | `password` / `api_key` / `token` / `secret` / `authorization` / `cookie` 等 `key: value` → `<redacted>` |
| 5 | Bearer 令牌 | `Bearer eyJ…` → `Bearer <redacted>` |
| 6 | sk- 密钥 | `sk-…` → `sk-<redacted>` |
| 7-8 | GitHub | `github_pat_…` / `gh[pousr]_…` |
| 9 | AWS | `AKIA…` |
| 10 | Slack | `xox[baprs]-…` |
| 11 | Google API | `AIza…` |
| 12 | JWT | `eyJ….….…` → `<jwt>` |

关掉：工具参数 `redact: false`，或 CLI `--no-redact`。
**已知边界**：只脱敏路径与密钥，不处理裸用户名、邮箱、手机号；不带盘符也不带前导分隔符的 `Users\name` 不匹配。

## 安装

- **市场**：DSH 桌面端 → 设置 → 插件 → 搜 `session-slice`。
- **npm**：`dsh plugin --profile <profile> add dsh-session-slice`
- **源码（GitHub）**：`dsh plugin --profile <profile> add github:xinming-chenniang/dsh-session-slice`
- 装完重启 DSH（宿主半部在启动时装载）。

## CLI（同一份渲染核心，可单独跑）

```powershell
node lib/share.mjs --out D:\x.html                 # 默认取 DSH_SESSION_ID / 最近一个会话
node lib/share.mjs --session 378c4307 --out D:\x.html
node lib/share.mjs --no-picker --out D:\x.html     # 直接出成品，不带选择面板
node lib/share.mjs --no-redact --out D:\x.html     # 关闭脱敏（自用排查时）
```

## 边界（诚实记账）

- **只出文件，不发链接**：本机没有托管面；对方要能打开，必须拿到这份 HTML。
- **脱敏是启发式**：12 条规则覆盖常见形态，不是审计级 DLP；发之前仍建议自己扫一眼。
- **思考/工具默认带**：不想要就 `include_reasoning: false` / `include_tools: false`（或预览页里取消勾选）。
- **图片**：走附件库内嵌（单张超 700KB 会缩，总预算 8MB）；超预算留占位框。
- **没有客户端按钮**：入口是 agent 工具；按钮/斜杠命令需要客户端半部，暂不做。

## 自检

```powershell
node test/smoke.mjs        # 模块模式 + 纯文本 + mock ctx 注册 + 两个工具真实执行（写临时文件，不弹浏览器）
node --test test/redact.test.mjs   # 11 条脱敏单测
```

## 实测经验（坑）

- **模块模式必须跳过 argv 解析**（2026-11-08）：宿主进程里 `await import()` share.mjs 时，`process.argv` 是 dsh 自己的启动参数；
  顶层照常解析会 `process.exit(2)`，**整个宿主被杀**。判据：宿主 stderr 出现「多余的参数: …app.asar\dsh」+ 崩溃日志 `host exited with 2`。
- **别用全局变量给模块传参**（2026-11-29 审计）：旧写法 `globalThis.__DSH_SHARE_OPTS__` 是进程级可变通道，并发调用会互相覆盖；
  现在选项编进 `import('./share.mjs?opts=<JSON>')` 的查询串。
- **`String.replace` 的回调返回串不做 `$1` 展开**（2026-11-29）：脱敏模板最初直接返回 `'$1<user>'`，结果页面上真的出现了字面量 `$1`。
- **脱敏要对 JSON 转义形态生效**：日志里路径常是 `C:\\Users\\name`，规则必须允许 1~4 个反斜杠。

## License

MIT
