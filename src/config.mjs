// Central env loading + fail-fast validation.
// The proxy refuses to start with a missing/weak key instead of running exposed.
//
// 工作区相关的一切都在启动时从环境变量读：CNB 给每个工作区注入
// ACC_PRODUCT_CONFIG_V2 / ACC_USER_ID / CNB_TOKEN / CNB_REPO_URL_HTTPS，
// 所以同一份代码换个工作区不需要改任何东西，也没有任何写死的仓库或令牌。

const PRODUCT_CONFIG_KEYS = ['ACC_PRODUCT_CONFIG_V2', 'ACC_PRODUCT_CONFIG'];

// IDE 的云端配置（endpoint + token）。非工作区环境（本地调试）可以缺失。
function readProductConfig() {
  for (const key of PRODUCT_CONFIG_KEYS) {
    const raw = process.env[key];
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      console.error(`[config] ${key} is not valid JSON; ignoring it.`);
    }
  }
  return null;
}

const product = readProductConfig();
const repo = process.env.CNB_REPO_SLUG || process.env.CNB_BUILD_REPO || '';
const productEndpoint = (process.env.PROXY_CATALOG_ENDPOINT || product?.endpoint || '').trim().replace(/\/+$/, '');
const productToken = process.env.PROXY_CATALOG_TOKEN || product?.authentication?.attributes?.token || '';
// UA 里的版本号跟 IDE 保持一致，云端会校验（缺 UA → 400 code 12403）。
const clientVersion = process.env.CLIENT_INFO_PRODUCT_VERSION || '2.178.0';

export const config = {
  port: Number(process.env.PROXY_PORT || 9001),
  // CNB repo slug (org/repo). CNB_REPO_SLUG or CNB_BUILD_REPO are built-in
  // variables present in CNB pipelines/workspaces, so you rarely need to set this by hand.
  repo,
  proxyKey: process.env.PROXY_KEY || '',
  upstreamToken: process.env.CNB_TOKEN || '',
  // Model ids advertised on /v1/models when neither the cloud catalog nor a
  // sniffed response has produced a list yet (see src/models.mjs).
  models: (process.env.PROXY_MODELS || 'deepseek-v4.1-flash,glm-5.3-flash,kimi-k3').split(',').map((s) => s.trim()).filter(Boolean),
  // Where the sniffed-model registry is persisted (survives a workspace hot
  // restart). Relative paths resolve against the process CWD (the run dir).
  modelsStatePath: process.env.PROXY_MODELS_STATE || 'models-state.json',
  maxBodyBytes: 4 * 1024 * 1024,
  upstreamTimeoutMs: Number(process.env.PROXY_UPSTREAM_TIMEOUT_MS || 15_000), // connect + first byte
  idleTimeoutMs: Number(process.env.PROXY_IDLE_TIMEOUT_MS || 300_000),        // per-stream idle cap (reset each chunk)
  authFailWindowMs: 60_000,
  authFailMax: 10,
  // 云端模型清单（IDE 同源）：endpoint/token/repos/userId 全部来自工作区运行时环境。
  catalog: {
    endpoint: productEndpoint,
    token: productToken || process.env.CNB_TOKEN || '',
    // IDE 调同一接口时传的是 git 仓库 URL（不是 org/repo slug）。
    repos: (process.env.PROXY_CATALOG_REPOS || process.env.CNB_REPO_URL_HTTPS || (repo ? `https://cnb.cool/${repo}` : '')).trim(),
    userId: process.env.ACC_USER_ID || '',
    // 与 IDE 的 PRODUCT_CONFIGURATION_CACHE_TIMEOUT 对齐（8 分钟）。
    refreshMs: Number(process.env.PROXY_CATALOG_REFRESH_MS || 480_000),
    statePath: process.env.PROXY_CATALOG_STATE || 'catalog-state.json',
    disabled: process.env.PROXY_CATALOG_DISABLED === '1',
    // 缺 UA 云端直接 400（code 12403），必须是 IDE 同款格式。
    userAgent: `CLI/${clientVersion} CodeBuddy/${clientVersion}`,
  },
  // auto | ide | classic（见文件末尾的上游推导）
  upstreamMode: '',
  // 主上游 / 回退上游（启动默认值 = resolveUpstream(upstreamMode)）。
  // 单次请求可被请求头 x-cnb2api-upstream-mode 覆盖，见 server.mjs。
  // 主上游 401/403/404 时本次请求重发到回退上游（见 proxy.mjs）。
  upstreamUrl: '',
  upstreamFallbackUrl: '',
};

// ---- 上游推导 ------------------------------------------------------------
// classic：CNB 内网 AI 网关 https://api.cnb.cool/<repo>/-/ai/chat/completions
// ide    ：IDE 实际在用的云端网关 {ACC_PRODUCT_CONFIG_V2.endpoint}/v2/chat/completions
// auto   ：有 IDE endpoint 就走 IDE，classic 作为回退；没有 endpoint 则只用 classic。
const classicUrl = process.env.UPSTREAM_OVERRIDE
  || (repo ? `https://api.cnb.cool/${repo}/-/ai/chat/completions` : '');
const ideEndpoint = (process.env.UPSTREAM_IDE_OVERRIDE || productEndpoint).trim().replace(/\/+$/, '');
const ideUrl = ideEndpoint ? `${ideEndpoint}/v2/chat/completions` : '';
// 显式回退上游只在测试钩子（UPSTREAM_OVERRIDE 系列）里出现；生产由 auto/ide 自行推导。
const classicFallbackUrl = process.env.UPSTREAM_FALLBACK_OVERRIDE || '';

export const UPSTREAM_MODES = ['auto', 'ide', 'classic'];

// 纯函数：mode → { mode, url, fallbackUrl }，供启动默认值与按请求头选择（server.mjs）共用。
// 返回值里的 mode 是「实际生效」的上游：ide 但没有 ideUrl 时退化为 classic。
// 故意不抛错——请求头写 ide 而工作区没有 IDE 端点时必须照常服务，
// 回 4xx 会让面板把账号打进冷却（见 upstream-mode-contract.md）。
export function resolveUpstream(upstreamMode) {
  const classic = { mode: 'classic', url: classicUrl, fallbackUrl: classicFallbackUrl };
  if (upstreamMode !== 'auto' && upstreamMode !== 'ide') return classic; // classic / 未知值
  if (!ideUrl) return classic;                                           // ide 端点缺失 → 退化
  return { mode: 'ide', url: ideUrl, fallbackUrl: classicUrl };
}

const mode = (process.env.PROXY_UPSTREAM_MODE || 'auto').trim().toLowerCase();
config.upstreamMode = mode;

if (!UPSTREAM_MODES.includes(mode)) {
  console.error(`[config] PROXY_UPSTREAM_MODE must be auto|ide|classic, got "${process.env.PROXY_UPSTREAM_MODE}". Refusing to start.`);
  process.exit(1);
}

// 启动时仍 fail-fast：显式要求 ide 却没端点属于配置错误，直接拒绝启动。
//（只有「请求头要求 ide」才降级为 classic，见 resolveUpstream。）
if (mode === 'ide' && !ideUrl) {
  console.error('[config] PROXY_UPSTREAM_MODE=ide requires ACC_PRODUCT_CONFIG_V2.endpoint (or PROXY_CATALOG_ENDPOINT). Refusing to start.');
  process.exit(1);
}

const defaultUpstream = resolveUpstream(mode);
config.upstreamUrl = defaultUpstream.url;
config.upstreamFallbackUrl = defaultUpstream.fallbackUrl;

if (!config.proxyKey) {
  console.error('[config] PROXY_KEY is required (env). Refusing to start with a default key.');
  process.exit(1);
}
if (!config.upstreamToken) {
  console.error('[config] CNB_TOKEN is required (env, injected by the pipeline stage). Refusing to start.');
  process.exit(1);
}
if (!config.upstreamUrl) {
  console.error('[config] upstream URL is empty: set CNB_REPO_SLUG (org/repo) or UPSTREAM_OVERRIDE. Refusing to start.');
  process.exit(1);
}
// 数字环境变量塞非法值时 Number() 得 NaN，setTimeout(fn, NaN) 按 0ms 立即触发 →
// 每条上游流瞬间 abort，全线不可用。fail-fast 在启动时拦下，而不是带病运行。
for (const [key, env] of [['upstreamTimeoutMs', 'PROXY_UPSTREAM_TIMEOUT_MS'], ['idleTimeoutMs', 'PROXY_IDLE_TIMEOUT_MS']]) {
  if (!Number.isFinite(config[key]) || config[key] <= 0) {
    console.error(`[config] ${env} must be a positive number (ms), got "${process.env[env]}". Refusing to start.`);
    process.exit(1);
  }
}
// 刷新间隔同理：NaN 会让 setInterval 变成 0ms 死循环刷云端接口。
if (!Number.isFinite(config.catalog.refreshMs) || config.catalog.refreshMs <= 0) {
  console.error(`[config] PROXY_CATALOG_REFRESH_MS must be a positive number (ms), got "${process.env.PROXY_CATALOG_REFRESH_MS}". Refusing to start.`);
  process.exit(1);
}
