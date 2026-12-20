// 显式的 none 也要保留。兼容不同客户端的字段名，不从开关或预算推断强度。
export function reasoningEffort(payload, nativeEffort) {
  for (const value of [nativeEffort, payload.reasoning_effort, payload.reasoning?.effort]) {
    if (typeof value !== 'string') continue;
    const effort = value.trim();
    if (effort) return effort;
  }
}
