/**
 * dsh-session-slice —— 宿主半部：
 *   ① share_session：把会话导出成「可勾选内容的单文件分享页」（给人看，落盘 + 可浏览器打开）
 *   ② session_read ：把会话读成纯文本（给 agent 自己查历史用；不落盘、不开浏览器，内容直接返回）
 *
 * 为什么是 agent 工具而不是斜杠命令/客户端按钮：
 *   工具在 Web / TUI / headless 三种 profile 里走同一条注册路径（`inject: ['tools']`），
 *   不依赖任何客户端槽位，也没有 `dsh.client` 声明要维护。代价是触发方式为「让 agent 调」，
 *   而不是界面上的按钮 —— 按钮版留到 0.2，先把能分发给别人的最小版本跑通。
 *
 * 渲染核心在 ./share.mjs：同一份代码也是 CLI（`node lib/share.mjs --out x.html`），
 *   并导出 toPlainText() 供 session_read 使用。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const name = 'dsh-session-slice';
/** 只等工具服务：没有它才真的没活干。 */
export const inject = ['tools'];

export const VERSION = '0.3.0';

function openInBrowser(file) {
  const [cmd, args] = process.platform === 'win32'
    ? ['cmd', ['/c', 'start', '', file]]
    : process.platform === 'darwin'
      ? ['open', [file]]
      : ['xdg-open', [file]];
  // 打不开浏览器不算失败：文件已经写好了，用户能自己双击。
  execFile(cmd, args, { windowsHide: true }, () => {});
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** 载入渲染核心：选项编进查询串（每次 import 携带自己的选项，并发调用不互踩），
 *  `t` 用于绕过模块缓存，改了 lib/share.mjs 立刻生效。 */
function loadShareModule(options) {
  const query = new URLSearchParams({ t: String(Date.now()), opts: JSON.stringify(options ?? {}) });
  return import(`./share.mjs?${query.toString()}`);
}

export function apply(ctx, config = {}) {
  const log = (message) => {
    if (typeof ctx?.logger?.info === 'function') ctx.logger.info(`dsh-session-slice: ${message}`);
  };
  const tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools;
  if (!tools || typeof tools.register !== 'function' || typeof ctx.effect !== 'function') {
    log('tools service unavailable; entry stays idle');
    return;
  }

  ctx.effect(() => {
    const disposeShare = tools.register({
      name: 'share_session',
      description:
        'Export a DSH session as a self-contained HTML share page the user can hand to anyone. '
        + 'The page opens in a browser with a picker: each turn can be turned on/off, and inside each turn the four parts — user message, model reasoning, tool calls, and assistant answer — are selectable independently. '
        + 'Pressing "导出所选" downloads the final clean HTML (no picker in it). The page is redacted by default with 12 deterministic rules (home directories, secret key-values, Bearer/sk-/GitHub/AWS/Slack/Google tokens, JWTs, private-key blocks) and the header shows how many replacements were made; pass redact:false to disable that. '
        + 'Use when the user asks to share or export a conversation, or says 分享会话 / 生成分享页. '
        + 'To just read a session\'s content yourself, use session_read instead — it returns text and writes nothing.',
      parameters: {
        type: 'object',
        properties: {
          session: { type: 'string', description: 'Session id or unique id prefix. Defaults to the session this tool is called from.' },
          out: { type: 'string', description: 'Absolute output path for the preview HTML. Defaults to ~/.dsh/session-share/<session8>-<timestamp>.html.' },
          title: { type: 'string', description: 'Page title. Defaults to the session title.' },
          include_reasoning: { type: 'boolean', description: 'Include model reasoning blocks in the preview (default true).' },
          include_tools: { type: 'boolean', description: 'Include tool calls in the preview (default true).' },
          open: { type: 'boolean', description: 'Open the preview in the default browser after writing it (default true).' },
          redact: { type: 'boolean', description: 'Apply the 12-rule deterministic redaction to the exported page (default true). Set false only when you know the session is free of secrets.' },
        },
        required: [],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{
          type: 'text',
          text: value.ok === false
            ? `share_session failed: ${value.error}`
            : `分享页已生成：${value.file}\n${value.turns} 轮 / ${value.items} 个条目${value.opened ? ' · 已在浏览器打开' : ''}${value.redact === false ? ' · 未脱敏' : ` · 已脱敏 ${value.redactions} 处`}\n下一步：勾选要分享的轮次与其中四类内容（发言 / 思考 / 工具 / 回答），点「导出所选」下载成品。`,
        }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        const sessionId = args?.session || (typeof session?.id === 'string' ? session.id : '');
        const options = {
          session: sessionId,
          title: args?.title || '',
          reasoning: args?.include_reasoning !== false,
          tools: args?.include_tools !== false,
          picker: true,
          redact: args?.redact !== false,
        };
        try {
          const mod = await loadShareModule(options);
          const result = mod.default;
          const file = args?.out || path.join(
            os.homedir(), '.dsh', 'session-slice',
            `${result.sessionId.replace(/^session-/, '').slice(0, 8)}-${stamp()}.html`,
          );
          fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
          fs.writeFileSync(file, result.html, 'utf8');
          const opened = args?.open !== false;
          if (opened) openInBrowser(file);
          log(`wrote ${file} (${result.turns} turns / ${result.items} items)`);
          return { ok: true, file, turns: result.turns, items: result.items, opened, redact: options.redact, redactions: result.redactions };
        } catch (error) {
          log(`failed: ${error?.message}`);
          return { ok: false, error: String(error?.message || error) };
        }
      },
      presentCall(args) {
        return { card: 'generic', title: 'Export session share page', kind: 'edit', rawInput: args?.session ? String(args.session) : undefined };
      },
    });

    const disposeRead = tools.register({
      name: 'session_read',
      description:
        'Read a DSH session as plain text (read-only, no files, no browser). '
        + 'Use when you need to inspect what was said in this session or in a previous/other session — e.g. to look up earlier decisions, configs, keys or context — '
        + 'instead of exporting a share page. Text comes back inline: one block per user message / assistant message / tool call, optionally filtered by a keyword. '
        + 'If the user wants to share the conversation with someone, use share_session instead.',
      parameters: {
        type: 'object',
        properties: {
          session: { type: 'string', description: 'Session id or unique id prefix. Defaults to the session this tool is called from.' },
          query: { type: 'string', description: 'Only return entries whose text contains this substring (case-insensitive).' },
          include_tools: { type: 'boolean', description: 'Include tool calls and their results (default true).' },
          include_reasoning: { type: 'boolean', description: 'Include model reasoning blocks (default false).' },
          max_chars: { type: 'number', description: 'Maximum characters to return (default 30000, capped at 200000).' },
        },
        required: [],
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object' },
        render: (_args, value) => [{
          type: 'text',
          text: value.ok === false ? `session_read failed: ${value.error}` : value.text,
        }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        const sessionId = args?.session || (typeof session?.id === 'string' ? session.id : '');
        const maxChars = Math.max(1000, Math.min(Number(args?.max_chars) || 30000, 200000));
        const options = {
          session: sessionId,
          title: '',
          reasoning: true,
          tools: args?.include_tools !== false,
          picker: false,
          images: false,
          out: '',
        };
        try {
          const mod = await loadShareModule(options);
          const text = mod.toPlainText({
            query: args?.query || '',
            tools: args?.include_tools !== false,
            reasoning: args?.include_reasoning === true,
            maxChars,
          });
          log(`read ${sessionId || '(current session)'} -> ${text.length} chars`);
          return { ok: true, text, chars: text.length };
        } catch (error) {
          log(`read failed: ${error?.message}`);
          return { ok: false, error: String(error?.message || error) };
        }
      },
      presentCall(args) {
        return { card: 'generic', title: 'Read session text', kind: 'read', rawInput: args?.session ? String(args.session) : undefined };
      },
    });

    return () => {
      try { disposeShare?.(); } catch { /* 卸载失败不影响其它工具 */ }
      try { disposeRead?.(); } catch { /* 同上 */ }
    };
  }, 'dsh-session-slice: tools');
}
