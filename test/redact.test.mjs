// lib/redact.mjs 的单测：不碰宿主、不读会话，纯函数。
// 跑法：node --test（本目录）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { REDACT_RULES, redact } from '../lib/redact.mjs'

test('规则条数是 12（页头/文档口径一致）', () => {
  assert.equal(REDACT_RULES.length, 12)
})

test('Windows / Unix 用户目录 → <user>（含 JSON 转义的反斜杠）', () => {
  const r1 = redact('C:\\Users\\28402\\.dsh\\profiles\\desktop')
  assert.equal(r1.text, 'C:\\Users\\<user>\\.dsh\\profiles\\desktop')
  const r1b = redact('C:\\\\Users\\\\28402\\\\project')
  assert.equal(r1b.text, 'C:\\\\Users\\\\<user>\\\\project')
  const r2 = redact('/home/alice/project')
  assert.equal(r2.text, '/home/<user>/project')
})

test('$n 模板真的展开（回归：回调返回串不做 $ 替换）', () => {
  const r = redact('token=abc123456')
  assert.ok(!r.text.includes('$1'), '模板未展开: ' + r.text)
  assert.equal(r.text, 'token=<redacted>')
})

test('密钥键值对 → <redacted>', () => {
  const r = redact('api_key=sk-live-abcdefghijklmnop\npassword: hunter2hunter2')
  assert.ok(!r.text.includes('sk-live-abcdefghijklmnop'))
  assert.ok(!r.text.includes('hunter2hunter2'))
  assert.ok(r.text.includes('<redacted>'))
  assert.ok(r.count >= 2)
})

test('Bearer / sk- / JWT / Google / Slack / AWS / GitHub 令牌', () => {
  const samples = [
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345',
    'sk-proj-ABCdef0123456789xyz',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'AIzaSyD-abcdefghijklmnopqrstuvwxyz012345',
    'xoxb-123456789012-abcdefghijkl',
    'AKIAIOSFODNN7EXAMPLE',
    'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',
    'github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz',
  ]
  for (const s of samples) {
    const r = redact(s)
    assert.ok(r.count >= 1, `未命中: ${s}`)
    assert.ok(r.text.includes('redacted') || r.text.includes('<jwt>'), `未替换: ${r.text}`)
  }
})

test('私钥整块移除', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'
  const r = redact(`前文\n${pem}\n后文`)
  assert.ok(!r.text.includes('MIIEowIBAAKCAQEA'))
  assert.ok(r.text.includes('<private key removed>'))
  assert.ok(r.text.startsWith('前文') && r.text.endsWith('后文'))
})

test('普通文字不误杀', () => {
  const text = 'token 治理是长期活；password 这个单词本身不敏感。路径 D:\\dsh\\plugins 不是用户目录。'
  const r = redact(text)
  assert.equal(r.count, 0)
  assert.equal(r.text, text)
})

test('byRule 计数与总数一致', () => {
  const r = redact('sk-abcdefghijklmnop\nsk-zyxwvutsrqponmlk')
  const sum = Object.values(r.byRule).reduce((a, b) => a + b, 0)
  assert.equal(sum, r.count)
  assert.equal(r.byRule.sk, 2)
})

test('幂等：脱敏结果再脱敏不再变化', () => {
  const once = redact('token=abcdef123456 C:\\Users\\bob\\x')
  const twice = redact(once.text)
  assert.equal(twice.text, once.text)
  assert.equal(twice.count, 0)
})

test('非字符串输入安全', () => {
  assert.equal(redact(null).count, 0)
  assert.equal(redact(undefined).text, '')
  assert.equal(redact(42).text, '42')
})

test('可只跑指定规则', () => {
  const r = redact('C:\\Users\\bob\\x and sk-abcdefghijklmnop', { rules: [REDACT_RULES[1]] })
  assert.equal(r.count, 1)
  assert.ok(r.text.includes('sk-abcdefghijklmnop'))
})
