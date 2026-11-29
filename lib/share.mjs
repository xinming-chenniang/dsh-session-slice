#!/usr/bin/env node
/**
 * 把 DSH 会话日志导出成一个「能发给别人看」的单文件 HTML。
 *
 * 用法：
 *   node session-slice.mjs                          # 当前会话（DSH_SESSION_ID）或最近一个
 *   node session-slice.mjs --session 7689adf7       # 按会话 id 前缀
 *   node session-slice.mjs --file <session.vN.jsonl[.zstd]> --out D:\x.html
 *   选项：--out <file> --title <t> --no-reasoning --no-tools --max-tool <n> --max-reasoning <n> --open
 *
 * 只读：不改任何会话文件。图片按附件库内嵌为 data URL（单张 ≤3MB，总预算 12MB）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { redact } from './redact.mjs';

/* 一份代码多用：
   - CLI：node share.mjs --out x.html（原有行为不变）
   - 模块（分享页）：调用方把选项编进 import 说明符（`?opts=<JSON>`），顶层执行完后从 default 取
            { html, sessionId, title, turns, items, counts }。用查询串而不是全局变量：每次 import 携带自己的
            选项，两次调用并发也不会互踩（旧写法 globalThis.__DSH_SHARE_OPTS__ 是全局可变通道，仅保留为兼容）。
   - 模块（agent 读）：同一份解析结果用 toPlainText() 渲染成纯文本（见文件末尾），
           不落盘、不弹浏览器，供 session_read 工具使用。 */
/* 模块模式（宿主内 `await import()`）不解析进程参数：此时 process.argv 是 dsh 宿主自己的启动参数
   （runtimeDir / profile / ...），照旧解析会把它们当成多余参数并 process.exit(2)，直接杀掉整个宿主
   —— 2026-11-08 的桌面端崩溃就是这么来的。CLI 模式（process.argv[1] 是本文件）才读 argv。 */
function optionsFromSpecifier() {
  try {
    const text = new URL(import.meta.url).searchParams.get('opts');
    if (text === null || text === '') return undefined;
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    // 查询串不是合法 JSON（旧调用方/手写 URL）：当作没给选项
    return undefined;
  }
}
const injectedOptions = optionsFromSpecifier() ?? globalThis.__DSH_SHARE_OPTS__;
const moduleMode = injectedOptions !== undefined;
const argv = moduleMode ? [] : process.argv.slice(2);
const opts = { session: '', file: '', out: '', title: '', reasoning: true, tools: true, injected: false, images: true, maxTool: 4000, maxReasoning: 20000, open: false, picker: true, redact: true, ...(injectedOptions || {}) };
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const next = () => argv[++i];
  if (a === '--session') opts.session = next();
  else if (a === '--file') opts.file = next();
  else if (a === '--out') opts.out = next();
  else if (a === '--title') opts.title = next();
  else if (a === '--no-reasoning') opts.reasoning = false;
  else if (a === '--no-tools') opts.tools = false;
  else if (a === '--injected') opts.injected = true;
  else if (a === '--no-images') opts.images = false;
  else if (a === '--max-tool') opts.maxTool = Number(next());
  else if (a === '--max-reasoning') opts.maxReasoning = Number(next());
  else if (a === '--open') opts.open = true;
  else if (a === '--no-picker') opts.picker = false;
  else if (a === '--no-redact') opts.redact = false;
  else if (a.startsWith('--')) { console.error('未知选项: ' + a); process.exit(2); }
  else if (!opts.session) opts.session = a;
  else { console.error('多余的参数: ' + a); process.exit(2); }
}

const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const sessionsRoot = process.env.DSH_SESSIONS_ROOT || path.join(home, 'sessions');
const attachRoot = path.join(home, 'attachments', 'v1', 'objects');

/** 追加写的日志是多帧 zstd；zstdDecompressSync 只解第一帧，所以按 magic 切帧。 */
function decompressAll(buf) {
  const starts = [];
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) starts.push(i);
  }
  if (starts.length === 0) return buf;
  const parts = [];
  for (let k = 0; k < starts.length; k++) {
    const from = starts[k];
    const to = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try { parts.push(zlib.zstdDecompressSync(buf.subarray(from, to))); }
    catch { break; } // 末帧可能正在写入
  }
  return Buffer.concat(parts);
}

function collectLogs() {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory() && depth < 4) walk(p, depth + 1);
      else if (/^session\.v\d+\.jsonl(\.zstd)?$/.test(ent.name)) {
        const st = fs.statSync(p);
        out.push({ file: p, sessionId: path.basename(dir), mtime: st.mtimeMs, size: st.size });
      }
    }
  };
  walk(sessionsRoot, 0);
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

function resolveLog() {
  if (opts.file) {
    if (!fs.existsSync(opts.file)) throw new Error('文件不存在: ' + opts.file);
    return { file: opts.file, sessionId: path.basename(path.dirname(opts.file)) };
  }
  const logs = collectLogs();
  if (!logs.length) throw new Error('没找到会话日志: ' + sessionsRoot);
  const want = opts.session || process.env.DSH_SESSION_ID || 'latest';
  if (want === 'latest') return logs[0];
  const needle = want.replace(/^session-/, '');
  const hit = logs.find((l) => l.sessionId === want || l.sessionId === 'session-' + needle || l.sessionId.includes(needle));
  if (!hit) {
    const recent = logs.slice(0, 10).map((l) => '  ' + l.sessionId).join('\n');
    throw new Error('没找到会话: ' + want + '\n最近的几个：\n' + recent);
  }
  return hit;
}

/* ---------- 文本工具 ---------- */
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const oneLine = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
/* ---------- 脱敏：确定性规则，见 redact.mjs ---------- */
let redactCount = 0;
/** 对一段文本套规则并累计次数（只作用于导出物；session_read 的纯文本走原件）。 */
function redactText(value) {
  if (opts.redact === false) return value;
  const result = redact(value);
  redactCount += result.count;
  return result.text;
}
/** 渲染前拷一份条目，把可脱敏字段替换掉（原 items 保持原件，供 toPlainText 用）。 */
function redactItem(it) {
  if (opts.redact === false) return it;
  const copy = { ...it };
  for (const key of ['text', 'reasoning', 'result', 'source']) {
    if (typeof copy[key] === 'string') copy[key] = redactText(copy[key]);
  }
  if (copy.args !== undefined && copy.args !== null) {
    const raw = typeof copy.args === 'string' ? copy.args : JSON.stringify(copy.args, null, 2);
    copy.args = redactText(raw);
  }
  if (copy.parsed && typeof copy.parsed === 'object') {
    copy.parsed = { ...copy.parsed };
    for (const key of Object.keys(copy.parsed)) {
      if (typeof copy.parsed[key] === 'string') copy.parsed[key] = redactText(copy.parsed[key]);
    }
  }
  return copy;
}

const bjTime = (ms, withDate = true) => {
  const d = new Date(ms);
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(d).reduce((acc, p) => ((acc[p.type] = p.value), acc), {});
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const time = `${parts.hour}:${parts.minute}`;
  return withDate ? `${date} ${time}` : time;
};

/* ---------- 极简 Markdown → HTML ---------- */
function inlineMd(text) {
  const codes = [];
  let s = text.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = s
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, '<img alt="$1" src="$2">')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(（])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
}

function md(src) {
  const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  let para = [];
  const flush = () => {
    if (para.length) {
      out.push('<p>' + inlineMd(para.map(esc).join('<br>')) + '</p>');
      para = [];
    }
  };
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)\s*$/);
    if (fence) {
      flush();
      const close = fence[1][0].repeat(fence[1].length);
      const body = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(close)) body.push(lines[i++]);
      i++;
      out.push(`<pre class="code"><code>${esc(body.join('\n'))}</code></pre>`);
      continue;
    }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      flush();
      const lv = Math.min(h[1].length + 2, 6);
      out.push(`<h${lv}>${inlineMd(esc(h[2]))}</h${lv}>`);
      i++;
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) { flush(); out.push('<hr>'); i++; continue; }
    if (/^\s*>/.test(line)) {
      flush();
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ''));
      out.push('<blockquote>' + md(quote.join('\n')) + '</blockquote>');
      continue;
    }
    if (/^\s*\|/.test(line) && /^\s*\|?[\s:|-]+\|[\s:|-]*$/.test(lines[i + 1] || '')) {
      flush();
      const cells = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(cells(lines[i++]));
      out.push('<table><thead><tr>' + head.map((c) => `<th>${inlineMd(esc(c))}</th>`).join('') + '</tr></thead><tbody>' +
        rows.map((r) => '<tr>' + r.map((c) => `<td>${inlineMd(esc(c))}</td>`).join('') + '</tr>').join('') + '</tbody></table>');
      continue;
    }
    const ul = line.match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
    if (ul) {
      flush();
      const ordered = /\d/.test(ul[1]);
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(/^\s*([-*+]|\d+[.)])\s+(.*)$/);
        if (!m) break;
        items.push('<li>' + inlineMd(esc(m[2])) + '</li>');
        i++;
      }
      out.push(ordered ? '<ol>' + items.join('') + '</ol>' : '<ul>' + items.join('') + '</ul>');
      continue;
    }
    if (!line.trim()) { flush(); i++; continue; }
    para.push(line);
    i++;
  }
  flush();
  return out.join('\n');
}

/* ---------- 读事件 ---------- */
const target = resolveLog();
const events = decompressAll(fs.readFileSync(target.file)).toString('utf8')
  .split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

const meta = { id: target.sessionId, cwd: '', created: 0, model: '', provider: '', preset: '', sandbox: '', approval: '' };
const items = [];
const toolById = new Map();
let title = '';
let lastTime = 0;
let userSeen = new Set();
let turnNo = 0;

const isText = (b) => b && b.type === 'text';

const imgCache = new Map();
let imgBudgetLeft = 8 * 1024 * 1024;
const SHRINK_PS = path.join(os.tmpdir(), 'dsh-share-shrink.ps1');
const SHRINK_SRC = `param([string]$In,[string]$Out,[int]$MaxW=1400,[int]$Quality=82)
Add-Type -AssemblyName System.Drawing
$img=[System.Drawing.Image]::FromFile($In)
$w=$img.Width; $h=$img.Height
if($w -gt $MaxW){ $h=[int]($h*$MaxW/$w); $w=$MaxW }
$bmp=New-Object System.Drawing.Bitmap($w,$h)
$g=[System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode='HighQualityBicubic'
$g.Clear([System.Drawing.Color]::White)
$g.DrawImage($img,0,0,$w,$h)
$enc=[System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object {$_.MimeType -eq 'image/jpeg'}
$p=New-Object System.Drawing.Imaging.EncoderParameters(1)
$p.Param[0]=New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality,[int]$Quality)
$bmp.Save($Out,$enc,$p)
$g.Dispose(); $bmp.Dispose(); $img.Dispose()`;

function shrink(file, maxW = 1400, quality = 82) {
  try {
    if (!fs.existsSync(SHRINK_PS)) fs.writeFileSync(SHRINK_PS, SHRINK_SRC, 'ascii');
    const out = path.join(os.tmpdir(), 'dsh-share-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.jpg');
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SHRINK_PS, '-In', file, '-Out', out, '-MaxW', String(maxW), '-Quality', String(quality)], { stdio: 'ignore', windowsHide: true });
    if (!fs.existsSync(out)) return null;
    const buf = fs.readFileSync(out);
    fs.unlinkSync(out);
    return buf;
  } catch { return null; }
}

function imageHtml(block) {
  const a = block.attachment || {};
  const id = String(a.attachmentId || '');
  if (!id) return '';
  if (imgCache.has(id)) return imgCache.get(id);
  const name = a.name || 'image';
  const kb = ((a.bytes || 0) / 1024).toFixed(0);
  const skip = (why) => `<figure class="img"><span class="ph">🖼 ${esc(name)}（${kb}KB，${why}）</span></figure>`;
  let html = skip('未内嵌');
  const hex = id.replace(/^sha256:/, '');
  const file = path.join(attachRoot, hex.slice(0, 2), hex);
  if (opts.images && fs.existsSync(file)) {
    let buf = fs.readFileSync(file);
    let mime = a.mediaType || 'image/png';
    const perImg = 700 * 1024;
    if (buf.length > perImg) {
      const small = shrink(file);
      if (small && small.length < buf.length) { buf = small; mime = 'image/jpeg'; }
    }
    if (buf.length * 1.37 > imgBudgetLeft) html = skip('超出内嵌预算');
    else {
      imgBudgetLeft -= buf.length * 1.37;
      html = `<figure class="img"><img src="data:${mime};base64,${buf.toString('base64')}" alt="${esc(name)}" loading="lazy"><figcaption>${esc(name)}${a.width ? ` · ${a.width}×${a.height || '?'}` : ''}</figcaption></figure>`;
    }
  }
  imgCache.set(id, html);
  return html;
}

for (const ev of events) {
  const d = ev.data || {};
  if (ev.time) lastTime = Math.max(lastTime, ev.time);
  switch (ev.type) {
    case 'session':
      meta.cwd = ev.cwd || d.cwd || meta.cwd;
      meta.created = ev.createdAt || d.createdAt || meta.created;
      meta.version = ev.version || d.version || meta.version;
      break;
    case 'session/title':
      if (d.title) title = d.title;
      break;
    case 'permission/preset':
      meta.preset = d.preset || meta.preset;
      break;
    case 'sandbox/mode':
      meta.sandbox = d.mode || meta.sandbox;
      break;
    case 'approval/policy':
      meta.approval = d.policy || meta.approval;
      break;
    case 'request/header':
      if (!meta.model && d.header && d.header.config) {
        meta.model = d.header.config.model || '';
        meta.provider = d.header.config.provider || '';
      }
      break;
    case 'turn/start':
      turnNo = d.turn || turnNo;
      break;
    case 'user/message': {
      const id = d.id || ev.seq;
      if (userSeen.has(id)) break;
      userSeen.add(id);
      const srcKind = (d.source && d.source.kind) || 'user';
      if (srcKind !== 'user' && !opts.injected) break;
      const text = (d.content || []).filter(isText).map((c) => c.text).join('\n');
      const imgs = (d.content || []).filter((c) => c.type === 'image').map(imageHtml).join('');
      if (!text.trim() && !imgs) break;
      items.push({ kind: 'user', seq: ev.seq, time: ev.time, text, imgs, source: srcKind, turn: turnNo });
      break;
    }
    case 'assistant/message': {
      const msg = d.message || {};
      const blocks = Array.isArray(msg.content) ? msg.content : [];
      const reasoning = blocks.filter((b) => b.type === 'reasoning').map((b) => b.text || '').join('\n\n').trim();
      const text = blocks.filter(isText).map((b) => b.text || '').join('\n\n').trim();
      const imgs = blocks.filter((b) => b.type === 'image').map(imageHtml).join('');
      if (!reasoning && !text && !imgs) break;
      items.push({ kind: 'assistant', seq: ev.seq, time: ev.time, reasoning, text, imgs, turn: d.turn || turnNo });
      break;
    }
    case 'tool/call': {
      if (!opts.tools) break;
      let args = d.arguments;
      let parsed = null;
      if (typeof args === 'string') { try { parsed = JSON.parse(args); } catch { parsed = null; } }
      else parsed = args;
      const item = { kind: 'tool', seq: ev.seq, time: ev.time, name: d.name || 'tool', args, parsed, result: '', isImage: false, turn: turnNo };
      toolById.set(d.callId, item);
      items.push(item);
      break;
    }
    case 'tool/result': {
      if (!opts.tools) break;
      const item = toolById.get(d.toolCallId || (d.message && d.message.toolCallId));
      const blocks = (d.message && Array.isArray(d.message.content)) ? d.message.content : [];
      const text = blocks.filter(isText).map((b) => b.text || '').join('\n');
      const imgs = blocks.filter((b) => b.type === 'image').map(imageHtml).join('');
      if (item) {
        item.result = text;
        item.imgs = imgs;
      }
      break;
    }
    default:
      break;
  }
}

/* ---------- 渲染条目 ---------- */
function toolSummary(it) {
  const p = it.parsed || {};
  const key = ['file_path', 'path', 'command', 'description', 'query', 'pattern', 'url', 'prompt', 'subject', 'job_id', 'target', 'goal']
    .find((k) => typeof p[k] === 'string' && p[k].trim());
  const hint = key ? oneLine(p[key], 110) : '';
  let first = it.result || '';
  const inner = /<content>([\s\S]*)$/.exec(first);
  if (inner) first = inner[1];
  first = first.replace(/<\/?(path|type|content|file|message)>/g, ' ');
  return { label: it.name, hint, first: first ? oneLine(first, 110) : '' };
}

function renderItem(it) {
  const anchor = it.seq ? ` id="s${it.seq}"` : '';
  if (it.kind === 'user') {
    if (it.source && it.source !== 'user') {
      return `<details class="tool injected"${anchor}>
        <summary><span class="tool-name">注入内容</span><span class="tool-hint">${esc(it.source)} · ${it.text.length} 字（默认不展开）</span></summary>
        <div class="tool-body"><pre class="code">${esc(it.text)}</pre>${it.imgs}</div>
      </details>`;
    }
    return `<section class="msg user" data-part="user"${anchor}>
      <div class="who">你 <time>${it.time ? bjTime(it.time, false) : ''}</time></div>
      <div class="bubble">${md(it.text)}${it.imgs}</div>
    </section>`;
  }
  if (it.kind === 'assistant') {
    const r = opts.reasoning && it.reasoning
      ? `<details class="think" data-part="reasoning"><summary>思考过程 · ${it.reasoning.length} 字</summary><div class="md">${md(it.reasoning.length > opts.maxReasoning ? it.reasoning.slice(0, opts.maxReasoning) + '\n\n……（已截断）' : it.reasoning)}</div></details>`
      : '';
    return `<section class="msg assistant"${anchor}>
      <div class="who">DSH <time>${it.time ? bjTime(it.time, false) : ''}</time></div>
      ${r}<div class="md" data-part="answer">${md(it.text)}</div>${it.imgs}
    </section>`;
  }
  // tool
  const s = toolSummary(it);
  let res = it.result || '';
  let cut = false;
  if (opts.maxTool > 0 && res.length > opts.maxTool) { res = res.slice(0, opts.maxTool); cut = true; }
  const argsText = typeof it.args === 'string' ? it.args : JSON.stringify(it.args ?? {}, null, 2);
  return `<details class="tool" data-part="tool"${anchor}>
    <summary><span class="tool-name">${esc(s.label)}</span>${s.hint ? `<span class="tool-hint">${esc(s.hint)}</span>` : ''}${s.first ? `<span class="tool-first">↳ ${esc(s.first)}</span>` : ''}</summary>
    <div class="tool-body">
      <div class="lbl">参数</div><pre class="code">${esc(argsText)}</pre>
      ${res ? `<div class="lbl">结果${cut ? '（截断）' : ''}</div><pre class="code">${esc(res)}${cut ? '\n……（已截断）' : ''}</pre>` : '<div class="lbl">（无输出）</div>'}
    </div>
  </details>${it.imgs || ''}`;
}

/* 按轮次分组：预览页据此做「勾选 → 导出所选」 */
const groups = [];
for (const it of items) {
  const t = it.turn == null ? (groups.length ? groups[groups.length - 1].turn : 0) : it.turn;
  if (!groups.length || groups[groups.length - 1].turn !== t) groups.push({ turn: t, items: [] });
  groups[groups.length - 1].items.push(it);
}
const body = groups.map((g) => `<section class="turn" data-turn="${g.turn}">\n${g.items.map((it) => renderItem(redactItem(it))).join('\n')}\n</section>`).join('\n');
const counts = { user: items.filter((i) => i.kind === 'user' && (!i.source || i.source === 'user')).length, tool: items.filter((i) => i.kind === 'tool').length };

/* 选择面板：只在预览版出现；成品由页面里的 JS 克隆 DOM 后剥掉。
   两级：轮 + 轮内四类（发言 / 思考 / 工具 / 回答），某类在该轮确实有时才列出。 */
const PARTS = [['user', '发言'], ['reasoning', '思考'], ['tool', '工具'], ['answer', '回答']];
const partsOf = (g) => ({
  user: g.items.some((i) => i.kind === 'user' && (!i.source || i.source === 'user')),
  reasoning: g.items.some((i) => i.kind === 'assistant' && i.reasoning),
  tool: g.items.some((i) => i.kind === 'tool'),
  answer: g.items.some((i) => i.kind === 'assistant' && i.text),
});
const pickerHtml = !opts.picker ? '' : `<details class="picker" id="picker" open>
  <summary>选择要分享的内容 <span class="pcount" id="pcount"></span></summary>
  <div class="plist">${groups.map((g) => {
    const firstUser = g.items.find((i) => i.kind === 'user' && (!i.source || i.source === 'user'));
    const text = firstUser ? oneLine(redactText(firstUser.text), 52) : '（本轮没有可显示的提问）';
    const time = firstUser && firstUser.time ? bjTime(firstUser.time, false) : '';
    const has = partsOf(g);
    const subs = PARTS.filter(([k]) => has[k]).map(([k, label]) =>
      `<label class="psub-item"><input type="checkbox" data-pcb="${g.turn}:${k}" checked>${label}</label>`).join('');
    return `<div class="pblock">
      <label class="prow"><input type="checkbox" data-tcb="${g.turn}" checked><span class="pn">${g.turn}</span><span class="pt">${esc(text)}</span><span class="pm">${esc(time)}</span></label>
      <div class="psub">${subs}</div>
    </div>`;
  }).join('\n')}</div>
  <div class="pact"><button id="selAll">全选</button><button id="selNone">全不选</button><button id="exportSel" class="primary">导出所选</button><span class="pnote">取消的部分在下面预览里会变淡</span></div>
</details>`;

const finalTitle = opts.title || title || 'DSH 会话 · ' + meta.id.replace(/^session-/, '').slice(0, 8);
const chips = [
  meta.model ? `${esc(meta.provider || 'deepseek')}/${esc(meta.model)}` : '',
  meta.cwd ? esc(redactText(meta.cwd)) : '',
  meta.created ? '开始 ' + bjTime(meta.created) : '',
  lastTime ? '最后 ' + bjTime(lastTime) : '',
  `${counts.user} 条提问 · ${counts.tool} 次工具调用`,
  opts.redact === false ? '' : `已脱敏 ${redactCount} 处`,
  meta.preset ? '权限 ' + esc(meta.preset) : '',
  meta.sandbox ? '沙箱 ' + esc(meta.sandbox) : '',
].filter(Boolean);

const CSS = `
:root{color-scheme:light dark;--bg:#f6f7f9;--fg:#1c1f23;--mut:#6b7280;--card:#fff;--line:#e5e7eb;--code:#f3f4f6;--user:#e8f1ff;--tool:#fafafa;--accent:#2f6feb}
@media (prefers-color-scheme:dark){:root{--bg:#14161a;--fg:#e6e8eb;--mut:#9aa3ad;--card:#1b1e24;--line:#2a2f36;--code:#22262d;--user:#1e2b3f;--tool:#191c21;--accent:#6aa3ff}}
[data-theme=light]{--bg:#f6f7f9;--fg:#1c1f23;--mut:#6b7280;--card:#fff;--line:#e5e7eb;--code:#f3f4f6;--user:#e8f1ff;--tool:#fafafa;--accent:#2f6feb}
[data-theme=dark]{--bg:#14161a;--fg:#e6e8eb;--mut:#9aa3ad;--card:#1b1e24;--line:#2a2f36;--code:#22262d;--user:#1e2b3f;--tool:#191c21;--accent:#6aa3ff}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.75 -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;letter-spacing:.005em}
.bar{position:sticky;top:0;z-index:5;display:flex;gap:10px;align-items:center;padding:10px 18px;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
.bar .t{font-weight:600;font-size:14px;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:45vw}
.bar .sp{flex:1}
.bar input{width:220px;padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);font-size:13px}
.bar button{padding:6px 10px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);font-size:13px;cursor:pointer}
.bar button:hover{border-color:var(--accent);color:var(--accent)}
main{max-width:920px;margin:0 auto;padding:26px 20px 80px}
.head h1{font-size:24px;line-height:1.35;margin:6px 0 12px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:24px}
.chip{font-size:12px;color:var(--mut);border:1px solid var(--line);border-radius:999px;padding:2px 10px;background:var(--card)}
.msg{margin:22px 0;padding:2px 0}
.msg .who{font-size:12px;color:var(--mut);margin:0 0 6px 2px}
.msg .who time{opacity:.75;margin-left:6px}
.msg .bubble{background:var(--user);border:1px solid color-mix(in srgb,var(--accent) 22%,var(--line));border-radius:14px;padding:12px 16px}
.md>:first-child{margin-top:0}.md>:last-child{margin-bottom:0}
.md p{margin:.55em 0}
.md h3,.md h4,.md h5,.md h6{margin:1.1em 0 .4em;line-height:1.4}
.md ul,.md ol{margin:.5em 0;padding-left:1.5em}
.md li{margin:.2em 0}
.md blockquote{margin:.6em 0;padding:.2em 0 .2em 14px;border-left:3px solid var(--line);color:var(--mut)}
.md a{color:var(--accent);text-decoration:none}.md a:hover{text-decoration:underline}
.md code{background:var(--code);border-radius:4px;padding:1px 5px;font-size:.88em;font-family:"Cascadia Code",Consolas,monospace}
.md table{border-collapse:collapse;margin:.7em 0;font-size:.92em;display:block;overflow-x:auto}
.md th,.md td{border:1px solid var(--line);padding:6px 10px;text-align:left}
.md th{background:var(--tool);font-weight:600}
pre.code{background:var(--code);border:1px solid var(--line);border-radius:10px;padding:12px 14px;overflow:auto;max-height:420px;font-size:12.5px;line-height:1.6;font-family:"Cascadia Code",Consolas,monospace;white-space:pre-wrap;word-break:break-word}
details.think{margin:0 0 10px 0;border:1px dashed var(--line);border-radius:10px;background:var(--tool)}
details.think summary{cursor:pointer;padding:7px 12px;font-size:12.5px;color:var(--mut)}
details.think .md{padding:4px 14px 12px;font-size:14px;color:var(--mut)}
details.tool{margin:8px 0;border:1px solid var(--line);border-radius:10px;background:var(--tool)}
details.tool summary{cursor:pointer;padding:8px 12px;font-size:13px;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;list-style:none}
details.tool summary::-webkit-details-marker{display:none}
details.tool summary::before{content:"▸";color:var(--mut);font-size:11px;transition:transform .15s}
details.tool[open] summary::before{transform:rotate(90deg)}
.tool-name{font-weight:600;font-family:"Cascadia Code",Consolas,monospace;color:var(--accent)}
.tool-hint{color:var(--mut);font-size:12px;font-family:"Cascadia Code",Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:46ch}
.tool-first{flex-basis:100%;color:var(--mut);font-size:12px;font-family:"Cascadia Code",Consolas,monospace;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tool-body{padding:2px 12px 12px}
.lbl{font-size:11px;color:var(--mut);margin:8px 0 4px;text-transform:uppercase;letter-spacing:.04em}
figure.img{margin:12px 0}
figure.img img{max-width:100%;border-radius:10px;border:1px solid var(--line)}
figure.img figcaption{font-size:12px;color:var(--mut);margin-top:4px}
.ph{display:inline-block;font-size:13px;color:var(--mut);border:1px dashed var(--line);border-radius:8px;padding:6px 10px}
footer{max-width:920px;margin:0 auto;padding:0 20px 40px;color:var(--mut);font-size:12px;border-top:1px solid var(--line);padding-top:14px}
.hidden{display:none!important}
body.hide-tools details.tool,body.hide-tools details.injected{display:none!important}
.picker{position:sticky;top:49px;z-index:4;margin:0 0 22px;background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden;box-shadow:0 2px 10px rgba(0,0,0,.06)}
.picker>summary{cursor:pointer;padding:10px 14px;font-size:13.5px;font-weight:600;list-style:none}
.picker>summary::-webkit-details-marker{display:none}
.picker>summary::before{content:"▸ ";color:var(--mut);font-size:11px}
.picker[open]>summary::before{content:"▾ "}
.pcount{font-weight:400;color:var(--mut);font-size:12px;margin-left:6px}
.plist{max-height:min(44vh,400px);overflow:auto;padding:0 10px 6px}
.prow{display:flex;gap:10px;align-items:baseline;padding:5px 6px;border-radius:8px;cursor:pointer;font-size:13px}
.prow:hover{background:var(--code)}
.prow input{margin:0;flex:0 0 auto;accent-color:var(--accent)}
.pn{color:var(--mut);font-family:"Cascadia Code",Consolas,monospace;min-width:2.2em;text-align:right;font-size:12px}
.pt{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pm{color:var(--mut);font-size:12px}
.pact{display:flex;gap:8px;align-items:center;padding:8px 12px 12px;flex-wrap:wrap}
.pact button{padding:6px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--fg);font-size:13px;cursor:pointer}
.pact button:hover{border-color:var(--accent);color:var(--accent)}
.pact button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.pact button.primary:hover{filter:brightness(1.08);color:#fff}
.pnote{color:var(--mut);font-size:12px}
.pblock{padding:3px 0;border-bottom:1px solid color-mix(in srgb,var(--line) 55%,transparent)}
.pblock:last-child{border-bottom:0}
.psub{display:flex;gap:14px;padding:0 6px 7px 34px;flex-wrap:wrap}
.psub-item{display:inline-flex;gap:5px;align-items:center;font-size:12px;color:var(--mut);cursor:pointer}
.psub-item input{margin:0;accent-color:var(--accent)}
.prow input:indeterminate{opacity:.55}
.turn.off,.part-off{opacity:.28;transition:opacity .12s}
@media print{.bar,.picker{display:none}body{background:#fff;color:#000}details[open] .tool-body,.tool-body{display:block}}
`;

const JS = `
(function(){
  var root=document.documentElement;
  var saved=localStorage.getItem('dsh-share-theme');
  if(saved) root.setAttribute('data-theme',saved);
  var btn=document.getElementById('theme');
  function label(){var t=root.getAttribute('data-theme')||'auto';btn.textContent=t==='dark'?'🌙 深色':t==='light'?'☀️ 浅色':'🌗 跟随系统';}
  label();
  btn.onclick=function(){
    var t=root.getAttribute('data-theme')||'auto';
    var next=t==='auto'?'dark':t==='dark'?'light':'auto';
    if(next==='auto'){root.removeAttribute('data-theme');localStorage.removeItem('dsh-share-theme');}
    else{root.setAttribute('data-theme',next);localStorage.setItem('dsh-share-theme',next);}
    label();
  };
  document.getElementById('expand').onclick=function(){document.querySelectorAll('details').forEach(function(d){d.open=true;});};
  document.getElementById('collapse').onclick=function(){document.querySelectorAll('details').forEach(function(d){d.open=false;});};
  var tt=document.getElementById('toggleTools');
  tt.onclick=function(){
    var hidden=document.body.classList.toggle('hide-tools');
    tt.textContent=hidden?'显示工具':'隐藏工具';
  };
  var q=document.getElementById('q');
  q.addEventListener('input',function(){
    var s=q.value.trim().toLowerCase();
    document.querySelectorAll('main section.msg, main details.tool').forEach(function(el){
      if(!s){el.classList.remove('hidden');return;}
      el.classList.toggle('hidden',el.textContent.toLowerCase().indexOf(s)<0);
    });
  });
  q.addEventListener('keydown',function(e){if(e.key==='Escape'){q.value='';q.dispatchEvent(new Event('input'));}});
  window.addEventListener('beforeprint',function(){document.querySelectorAll('details').forEach(function(d){d.dataset.was=d.open?'1':'0';d.open=true;});});
  window.addEventListener('afterprint',function(){document.querySelectorAll('details').forEach(function(d){d.open=d.dataset.was==='1';});});
  /* —— 选择轮次：只存在于预览版；成品里 picker 被剥掉，这段自然跳过 —— */
  var picker=document.getElementById('picker');
  if(picker){
    var tcbAll=Array.prototype.slice.call(picker.querySelectorAll('input[data-tcb]'));
    var pcbAll=Array.prototype.slice.call(picker.querySelectorAll('input[data-pcb]'));
    var pcount=document.getElementById('pcount');
    function splitPcb(cb){ var v=cb.getAttribute('data-pcb').split(':'); return {turn:v[0],part:v[1]}; }
    function pcbOf(turn){ return pcbAll.filter(function(cb){return splitPcb(cb).turn===turn;}); }
    function sync(){
      var selTurns=0, total=tcbAll.length;
      tcbAll.forEach(function(tcb){
        var t=tcb.getAttribute('data-tcb');
        var subs=pcbOf(t);
        var on=subs.filter(function(c){return c.checked;}).length;
        tcb.checked = on>0 && on===subs.length;
        tcb.indeterminate = on>0 && on<subs.length;
        if(on>0) selTurns++;
      });
      Array.prototype.slice.call(document.querySelectorAll('section.turn')).forEach(function(turnEl){
        var t=turnEl.getAttribute('data-turn');
        var subs=pcbOf(t);
        var any=subs.some(function(c){return c.checked;});
        turnEl.classList.toggle('off',!any);
        turnEl.querySelectorAll('[data-part]').forEach(function(el){
          var p=el.getAttribute('data-part');
          var cb=subs.filter(function(c){return splitPcb(c).part===p;})[0];
          el.classList.toggle('part-off',!!cb && !cb.checked);
        });
      });
      if(pcount)pcount.textContent='已选 '+selTurns+' / '+total+' 轮';
    }
    function setTurn(turn,on){
      pcbOf(turn).forEach(function(c){c.checked=on;});
      sync();
    }
    pcbAll.forEach(function(cb){cb.addEventListener('change',sync);});
    tcbAll.forEach(function(tcb){
      tcb.addEventListener('change',function(){setTurn(tcb.getAttribute('data-tcb'),tcb.checked);});
    });
    document.getElementById('selAll').onclick=function(){pcbAll.forEach(function(c){c.checked=true;});sync();};
    document.getElementById('selNone').onclick=function(){pcbAll.forEach(function(c){c.checked=false;});sync();};
    document.getElementById('exportSel').onclick=function(){
      var want={};
      pcbAll.forEach(function(cb){var s=splitPcb(cb);(want[s.turn]=want[s.turn]||{})[s.part]=cb.checked;});
      var any=false;
      Object.keys(want).forEach(function(t){Object.keys(want[t]).forEach(function(p){if(want[t][p])any=true;});});
      if(!any){alert('至少选一项');return;}
      var doc=document.cloneNode(true);
      var kept=0;
      Array.prototype.slice.call(doc.querySelectorAll('section.turn')).forEach(function(turnEl){
        var t=turnEl.getAttribute('data-turn'), w=want[t];
        if(!w){turnEl.remove();return;}
        var on=false;
        Object.keys(w).forEach(function(p){if(w[p])on=true;});
        if(!on){turnEl.remove();return;}
        kept++;
        ['user','reasoning','answer','tool'].forEach(function(p){
          if(w[p]===false) turnEl.querySelectorAll('[data-part="'+p+'"]').forEach(function(e){e.remove();});
        });
        turnEl.querySelectorAll('section.msg.assistant').forEach(function(s){
          if(!s.querySelector('details.think, [data-part="answer"], img')) s.remove();
        });
      });
      var p=doc.getElementById('picker'); if(p)p.remove();
      var html='<!doctype html>\\n'+doc.documentElement.outerHTML;
      var name=(document.title||'会话分享').replace(/[\\/:*?"<>|]/g,'_');
      var blob=new Blob([html],{type:'text/html;charset=utf-8'});
      var a=document.createElement('a');
      a.href=URL.createObjectURL(blob);
      a.download=name+'（'+kept+'轮）.html';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function(){URL.revokeObjectURL(a.href);},2000);
    };
    sync();
  }
})();
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(finalTitle)}</title>
<style>${CSS}</style>
</head>
<body>
<div class="bar">
  <span class="t">${esc(finalTitle)}</span>
  <span class="sp"></span>
  <input id="q" type="search" placeholder="在本页里搜…（Esc 清空）">
  <button id="expand" title="展开所有折叠块">展开</button>
  <button id="collapse" title="折叠所有">折叠</button>
  <button id="toggleTools" title="隐藏所有工具调用，只留对话">隐藏工具</button>
  <button id="theme" title="切换明暗">🌗 跟随系统</button>
</div>
<main>
  <div class="head">
    <h1>${esc(finalTitle)}</h1>
    <div class="chips">${chips.map((c) => `<span class="chip">${c}</span>`).join('')}</div>
  </div>
  ${pickerHtml}
  ${body}
</main>
<footer>
  由 DeepSeek Harness 会话导出 · 单文件离线可看 · 会话 <code>${esc(meta.id)}</code> · 导出时间 ${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}
</footer>
<script>${JS}</script>
</body>
</html>
`;

const result = { html, sessionId: meta.id, title: finalTitle, turns: groups.length, items: items.length, counts, redactions: redactCount, outFile: '' };

/* ---------- agent 模式：同一次解析结果 → 纯文本 ----------
   给 session_read 用：不落盘、不开浏览器，内容直接回给调用方。
   与分享页解耦：query 过滤 / 是否带工具·思考 / 字符预算。
   形态：一行一块，[用户] / [助手] / [思考] / [工具]；块之间空行。 */
export function toPlainText({ query = '', tools = true, reasoning = false, maxChars = 30000 } = {}) {
  const q = String(query || '').trim().toLowerCase();
  const budget = Math.max(200, Number(maxChars) || 30000);
  const lines = [];
  let used = 0;
  let matched = 0;
  let shown = 0;
  let truncated = false;
  for (const it of items) {
    if (it.kind === 'tool' && !tools) continue;
    let line;
    if (it.kind === 'user') {
      line = `[用户] ${String(it.text || '').trim()}${it.imgs ? '（含图）' : ''}`;
    } else if (it.kind === 'assistant') {
      const parts = [];
      if (reasoning && it.reasoning) parts.push(`[思考] ${it.reasoning.trim()}`);
      if (it.text) parts.push(`[助手] ${it.text.trim()}${it.imgs ? '（含图）' : ''}`);
      line = parts.join('\n');
    } else {
      const a = typeof it.args === 'string' ? it.args : JSON.stringify(it.args ?? {});
      const res = String(it.result || '').replace(/\s+/g, ' ').trim();
      line = `[工具] ${it.name} ${String(a || '').slice(0, 240)}${res ? ` → ${res.slice(0, 400)}` : ''}`;
    }
    if (!line.trim()) continue;
    if (q && !line.toLowerCase().includes(q)) continue;
    matched++;
    if (used + line.length + 1 > budget) { truncated = true; break; }
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  const header = [
    `# ${finalTitle}`,
    `session: ${meta.id}`,
    `${groups.length} 轮 / ${items.length} 条目` + (q ? ` · 过滤: ${query}` : '') + ` · 返回 ${shown}/${matched} 条` + (reasoning ? '' : ' · 不含思考'),
  ].join('\n');
  const tail = truncated ? `\n…（已截断：只返回前 ${shown} 条，可用 query 收窄或调大 max_chars）` : '';
  return header + '\n\n' + (lines.length ? lines.join('\n\n') : '（没有匹配的内容）') + tail;
}

/* 被当 CLI 直接跑：process.argv[1] 就是本文件；被模块 import 时不是。 */
const isCli = (() => {
  try { return !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href } catch { return false }
})();

if (isCli || opts.out) {
  const outFile = opts.out || path.join(process.cwd(), `dsh-share-${meta.id.replace(/^session-/, '').slice(0, 8)}.html`);
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(outFile, html, 'utf8');
  result.outFile = outFile;
  const kb = (Buffer.byteLength(html) / 1024).toFixed(0);
  console.log(`已导出: ${outFile}  (${kb} KB, ${groups.length} 轮 · ${items.length} 个条目: ${counts.user} 提问 / ${counts.tool} 工具调用)`);
  console.log(opts.redact === false ? '  脱敏：关闭（--no-redact）' : `  脱敏：已替换 ${redactCount} 处（家目录 / 密钥键值 / 各类令牌，共 12 条规则）`);
  if (opts.picker) console.log('  预览版：页面顶部勾选轮次 → 点「导出所选」下载成品（成品不含选择面板）');
  if (opts.open) execFile('cmd', ['/c', 'start', '', outFile]);
}

export default result;
