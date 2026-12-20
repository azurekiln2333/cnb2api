// 云端模型清单（和 IDE 看到的完全一致）。
//
// 为什么需要它：模型网关本身没有「列模型」接口，它只是按请求里的 model 路由，
// 响应回显的也是你发过去的名字，所以靠响应嗅探永远只能得到一条 deepseek-v4.1-flash。
// IDE 里那 9 个模型来自 CodeBuddy 的云端商品配置接口：
//
//   GET {endpoint}/v3/config?repos=<git 仓库 URL>
//   endpoint = ACC_PRODUCT_CONFIG_V2.endpoint（每个工作区自带，无需硬编码）
//   token    = 同一份配置的 authentication.attributes.token
//   headers  = IDE 同款 UA + x-product + x-user-id（缺 UA 云端直接 400 code 12403）
//
// 响应 data.models 是全量，data.agents[cli].models 才是 IDE 实际可选的子集，
// 所以优先取后者。结果缓存 8 分钟（与 IDE 的 PRODUCT_CONFIGURATION_CACHE_TIMEOUT
// 一致）并原子落盘，重启先读缓存；刷新失败只告警，绝不抛错拖垮进程。
import fs from 'node:fs';
import { config } from './config.mjs';
import { log } from './log.mjs';

const c = config.catalog;

/** @type {string[]} 云端清单（IDE 子集优先） */
let models = [];
let fetchedAt = null;
let loaded = false;
let inflight = null;
let timer = null;

// 有 endpoint 有仓库才拉得动；显式 PROXY_CATALOG_DISABLED=1 时完全静默（测试用）。
export function enabled() {
  return !c.disabled && !!c.endpoint && !!c.repos;
}

function normalize(list) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(list) ? list : []) {
    if (typeof m !== 'string') continue;
    const id = m.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// 启动时先读缓存：云端接口抖动/断网也不至于让 /v1/models 空窗。
function loadCache() {
  if (loaded) return;
  loaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(c.statePath, 'utf8'));
    const list = normalize(parsed?.models);
    if (!list.length) return;
    models = list;
    fetchedAt = typeof parsed?.fetched_at === 'string' ? parsed.fetched_at : null;
    log.info('-', 'catalog: loaded cache', { count: list.length, path: c.statePath });
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('-', 'catalog: cache load failed', { err: String(e).slice(0, 160), path: c.statePath });
  }
}

// 先写 .tmp 再 rename：避免半写文件被下次启动当成有效缓存。
function persist() {
  try {
    const tmp = `${c.statePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ models, fetched_at: fetchedAt, endpoint: c.endpoint, updated_at: new Date().toISOString() }, null, 2));
    fs.renameSync(tmp, c.statePath);
  } catch (e) {
    log.warn('-', 'catalog: persist failed', { err: String(e).slice(0, 160), path: c.statePath });
  }
}

async function fetchCatalog() {
  const url = `${c.endpoint}/v3/config?repos=${encodeURIComponent(c.repos)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${c.token}`,
      'User-Agent': c.userAgent,
      'x-product': 'SaaS',
      'x-user-id': c.userId,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (json?.code !== 0) throw new Error(`code ${json?.code}: ${json?.msg || 'unknown'}`);
  const cli = (json?.data?.agents || []).find((a) => a?.name === 'cli');
  const cliModels = normalize(cli?.models);
  const allModels = normalize((json?.data?.models || []).map((m) => m?.id));
  const list = cliModels.length ? cliModels : allModels;
  if (!list.length) throw new Error('empty model list');
  return list;
}

// 单飞：并发调用共享同一次请求，后台定时 + 冷启动等待不会打出重复流量。
export function refresh() {
  if (!enabled()) return Promise.resolve(models.slice());
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const list = await fetchCatalog();
      const changed = list.join(',') !== models.join(',');
      models = list;
      fetchedAt = new Date().toISOString();
      persist();
      log.info('-', 'catalog: refreshed', { count: list.length, changed });
    } catch (e) {
      // 失败只告警：保留上一次的清单（含缓存），继续对外服务。
      log.warn('-', 'catalog: refresh failed (keeping previous list)', { err: String(e).slice(0, 200), count: models.length });
    } finally {
      inflight = null;
    }
    return models.slice();
  })();
  return inflight;
}

export function start() {
  loadCache();
  if (!enabled()) {
    log.warn('-', 'catalog: disabled', { endpoint: !!c.endpoint, repos: !!c.repos, flag: c.disabled });
    return;
  }
  refresh(); // 后台拉，不阻塞启动
  if (!timer) {
    timer = setInterval(refresh, c.refreshMs);
    timer.unref?.(); // 定时器不阻止进程退出
  }
}

// 冷启动兜底：第一次 /v1/models 最多等 ms，拿到就返回，拿不到先给旧值。
export async function ensure(ms = 2000) {
  loadCache();
  if (!enabled() || models.length) return models.slice();
  await Promise.race([refresh(), new Promise((r) => setTimeout(r, ms))]);
  return models.slice();
}

export function list() {
  loadCache();
  return models.slice();
}

export function snapshot() {
  loadCache();
  return { source: models.length ? 'catalog' : null, count: models.length, fetchedAt, endpoint: c.endpoint, enabled: enabled() };
}
