/**
 * 冒烟测试：不依赖宿主、不弹浏览器。
 *   ① share.mjs 当模块 import 能返回结果（且模块模式不写文件）
 *   ② toPlainText() 把同一次解析渲染成纯文本（agent 模式）
 *   ③ 插件入口在 mock ctx 下注册出 share_session + session_read
 *   ④ 两个工具 execute 真实跑通（分享页写临时文件；session_read 只返回文本）
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 默认跟「最近一个会话」走（share.mjs 的 latest），别钉死某个会过期消失的 id；
// 要测指定会话就设 SMOKE_SESSION=<id 前缀>。
const SESSION_PREFIX = process.env.SMOKE_SESSION || '';

/* ① share.mjs 模块模式：选项走 import 查询串（不再是全局变量） */
const shareOpts = { session: SESSION_PREFIX, picker: true, reasoning: true, tools: true, out: '' };
const { default: result, toPlainText } = await import('../lib/share.mjs?opts=' + encodeURIComponent(JSON.stringify(shareOpts)));

assert.ok(result.turns >= 1, 'should have at least one turn');
assert.ok(result.html.includes('id="picker"'), 'preview should contain the picker');
assert.ok(result.html.includes('input type="checkbox" data-tcb='), 'should have turn checkboxes');
assert.ok(result.html.includes('input type="checkbox" data-pcb='), 'should have part checkboxes');
assert.equal(result.outFile, '', 'module mode must not write a file');

/* ② agent 模式：纯文本 */
const plain = toPlainText({ reasoning: false, tools: true, maxChars: 20000 });
assert.ok(plain.startsWith('# '), 'text should start with a title header');
assert.ok(plain.includes('session: '), 'text should name the session');
assert.ok(plain.includes('[用户]') || plain.includes('[助手]'), 'text should carry message blocks');
const filtered = toPlainText({ query: 'zzz-一定不存在的词-zzz' });
assert.ok(filtered.includes('没有匹配的内容'), 'query with no hits should say so');
assert.ok(filtered.includes('过滤: '), 'query should be echoed in the header');

/* ③ 插件入口：mock ctx */
const fakeTools = {
  register(definition) {
    fakeTools.registered.set(definition.name, definition);
    return () => {};
  },
  registered: new Map(),
};
const ctx = {
  get: (serviceName) => (serviceName === 'tools' ? fakeTools : undefined),
  effect: (fn) => fn(),
  logger: { info() {} },
};
const plugin = await import('../lib/index.js');
plugin.apply(ctx);
assert.ok(fakeTools.registered.has('share_session'), 'share_session should be registered');
assert.ok(fakeTools.registered.has('session_read'), 'session_read should be registered');

/* ④a 分享工具真实执行 */
const outFile = path.join(os.tmpdir(), `dsh-share-smoke-${Date.now()}.html`);
const exec = { agent: { session: { id: SESSION_PREFIX, header: { cwd: process.cwd() } } } };
const toolResult = await fakeTools.registered.get('share_session').execute({ out: outFile, open: false }, exec);
assert.equal(toolResult.ok, true, `share_session failed: ${JSON.stringify(toolResult)}`);
assert.ok(fs.existsSync(outFile), 'tool should write the preview file');
const written = fs.readFileSync(outFile, 'utf8');
assert.ok(written.includes('id="picker"'), 'written preview should keep the picker');
assert.ok(written.includes('data-part="tool"') || written.includes('data-part="answer"'), 'written preview should carry part markers');

/* ④b session_read 真实执行（只返回文本，不写文件）
   预算给足：最近一个会话可能是「首条就是几千字的调度提示」那种，8000 字会被第一条挤爆。 */
const readResult = await fakeTools.registered.get('session_read').execute({ max_chars: 200000 }, exec);
assert.equal(readResult.ok, true, `session_read failed: ${JSON.stringify(readResult)}`);
assert.ok(readResult.text.startsWith('# '), 'session_read text should start with a header');
assert.ok(readResult.text.includes('[用户]') || readResult.text.includes('[助手]'), 'session_read should carry message blocks');
assert.ok(!readResult.text.includes('<!doctype html>'), 'session_read must be text, not HTML');

console.log(JSON.stringify({
  ok: true,
  turns: toolResult.turns,
  items: toolResult.items,
  previewBytes: written.length,
  readChars: readResult.text.length,
  file: outFile,
}));
fs.rmSync(outFile, { force: true });
