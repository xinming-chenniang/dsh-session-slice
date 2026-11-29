/**
 * 分享页的确定性脱敏（12 条规则）——本机生成、出网之前完成。
 *
 * 设计取舍：
 *   - **只做确定性替换**，不猜语义、不调用模型；误杀可接受，漏杀尽量少。
 *   - **只作用于导出物**（HTML / 预览页）。`session_read` 读给 agent 的纯文本走原件，
 *     不做脱敏——那是本机进程内的只读操作，脱敏反而会把 agent 要查的 key 弄没。
 *   - 每条规则都是全局、幂等的；`redact()` 返回替换次数，导出页头显示「已脱敏 N 处」。
 */

export const REDACT_RULES = [
  {
    id: 'pem',
    label: '私钥块',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    to: '<private key removed>',
  },
  {
    id: 'home-win',
    label: 'Windows 用户目录',
    // 分隔符允许 1~4 个反斜杠：日志里既有 C:\Users\x，也有 JSON 转义后的 C:\\Users\\x
    re: /([A-Za-z]:[\\/]{1,4}Users[\\/]{1,4})[^\\/\s"'<>]+/g,
    to: '$1<user>',
  },
  {
    id: 'home-posix',
    label: 'Unix 用户目录',
    re: /([\\/]{1,4}(?:home|Users)[\\/]{1,4})[^\\/\s"'<>]+/g,
    to: '$1<user>',
  },
  {
    id: 'kv-secret',
    label: '密钥键值',
    re: /\b(password|passwd|pwd|api[_-]?key|apikey|secret|token|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization|cookie)\b(\s*[:=]\s*)(["']?)(?!<)[^\s"',;&}\]]{3,}/gi,
    to: '$1$2$3<redacted>',
  },
  {
    id: 'bearer',
    label: 'Bearer 令牌',
    re: /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/gi,
    to: 'Bearer <redacted>',
  },
  {
    id: 'sk',
    label: 'sk- 密钥',
    re: /\bsk-[A-Za-z0-9_-]{10,}/g,
    to: 'sk-<redacted>',
  },
  {
    id: 'github-pat',
    label: 'GitHub PAT',
    re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    to: 'github_pat_<redacted>',
  },
  {
    id: 'github-token',
    label: 'GitHub 令牌',
    re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    to: 'ghp_<redacted>',
  },
  {
    id: 'aws',
    label: 'AWS 访问键',
    re: /\bAKIA[0-9A-Z]{16}\b/g,
    to: 'AKIA<redacted>',
  },
  {
    id: 'slack',
    label: 'Slack 令牌',
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    to: 'xox-<redacted>',
  },
  {
    id: 'google',
    label: 'Google API 键',
    re: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    to: 'AIza<redacted>',
  },
  {
    id: 'jwt',
    label: 'JWT',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g,
    to: '<jwt>',
  },
];

/** @typedef {{ text: string, count: number, byRule: Record<string, number> }} RedactResult */

/** 把 `$1`-风格模板编译成函数：`String.replace` 的回调返回串不做 $n 展开，必须自己拼。 */
function compileTo(to) {
  if (typeof to === 'function') return to;
  if (!to.includes('$')) return () => to;
  const parts = to.split(/(\$\d)/);
  return (...args) => parts
    .map((part) => {
      const m = /^\$(\d)$/.exec(part);
      return m ? (args[Number(m[1])] ?? '') : part;
    })
    .join('');
}

/**
 * 对一段文本套用全部规则。
 * @param {unknown} input
 * @param {{ rules?: typeof REDACT_RULES }} [options]
 * @returns {RedactResult}
 */
export function redact(input, options = {}) {
  let text = String(input ?? '');
  let count = 0;
  /** @type {Record<string, number>} */
  const byRule = {};
  const rules = Array.isArray(options.rules) ? options.rules : REDACT_RULES;
  for (const rule of rules) {
    let hits = 0;
    const to = compileTo(rule.to);
    text = text.replace(rule.re, (...args) => {
      hits += 1;
      return to(...args);
    });
    if (hits > 0) {
      byRule[rule.id] = (byRule[rule.id] || 0) + hits;
      count += hits;
    }
  }
  return { text, count, byRule };
}
