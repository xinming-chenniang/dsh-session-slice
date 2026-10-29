/**
 * 冒烟测试：不依赖宿主、不弹浏览器。
 *   ① share.mjs 当模块 import 能返回结果（且模块模式不写文件）
 *   ② 插件入口在 mock ctx 下注册出 share_session
 *   ③ 工具 execute 真实跑通，写到一个临时路径
 */
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SESSION_PREFIX = process.env.SMOKE_SESSION || '378c4307';

/* ① share.mjs 模块模式 */
globalThis.__DSH_SHARE_OPTS__ = { session: SESSION_PREFIX, picker: true, reasoning: true, tools: true, out: '' };
const { default: result } = await import('../lib/share.mjs?t=' + Date.now());
delete globalThis.__DSH_SHARE_OPTS__;

assert.ok(result.turns >= 1, 'should have at least one turn');
assert.ok(result.html.includes('id="picker"'), 'preview should contain the picker');
assert.ok(result.html.includes('input type="checkbox" data-tcb='), 'should have turn checkboxes');
assert.ok(result.html.includes('input type="checkbox" data-pcb='), 'should have part checkboxes');
assert.equal(result.outFile, '', 'module mode must not write a file');

/* ② 插件入口：mock ctx */
let registered = null;
const fakeTools = {
  register(definition) {
    registered = definition;
    return () => {};
  },
};
const ctx = {
  get: (serviceName) => (serviceName === 'tools' ? fakeTools : undefined),
  effect: (fn) => fn(),
  logger: { info() {} },
};
const plugin = await import('../lib/index.js');
plugin.apply(ctx);
assert.equal(registered?.name, 'share_session', 'tool should be registered');

/* ③ 工具真实执行 */
const outFile = path.join(os.tmpdir(), `dsh-share-smoke-${Date.now()}.html`);
const exec = { agent: { session: { id: SESSION_PREFIX, header: { cwd: process.cwd() } } } };
const toolResult = await registered.execute({ out: outFile, open: false }, exec);
assert.equal(toolResult.ok, true, `tool failed: ${JSON.stringify(toolResult)}`);
assert.ok(fs.existsSync(outFile), 'tool should write the preview file');
const written = fs.readFileSync(outFile, 'utf8');
assert.ok(written.includes('id="picker"'), 'written preview should keep the picker');
assert.ok(written.includes('data-part="tool"') || written.includes('data-part="answer"'), 'written preview should carry part markers');

console.log(JSON.stringify({
  ok: true,
  turns: toolResult.turns,
  items: toolResult.items,
  previewBytes: written.length,
  file: outFile,
}));
fs.rmSync(outFile, { force: true });
