// 上游模型名嗅探注册表。
//
// 背景：CNB 的 AI 网关没有「列模型」接口（/-/ai/models 等一律 404），
// 它只是按请求里的 model 路由，响应也只回显你发过去的名字——所以嗅探只能
// 确认「这个名字能用」，拿不到完整清单；完整清单在云端商品配置里（catalog.mjs）。
//
// 策略（三级优先，见 src/catalog.mjs）：
//   1. 云端商品配置清单（IDE 同源的 9 个模型）——请求网关前就能确定，最准；
//   2. 响应里嗅探到的 model 名（网关按请求路由，只回显你发过去的名字，
//      所以它只能作为云端清单不可用时的次选）；
//   3. config.models（PROXY_MODELS），首个请求发生前的兜底。
import fs from 'node:fs';
import { config } from './config.mjs';
import { log } from './log.mjs';
import { list as catalogList } from './catalog.mjs';

/** @type {string[]} 首见顺序的去重上游模型名 */
let observed = [];
const seen = new Set();
let loaded = false;

function load() {
  loaded = true;
  try {
    const raw = fs.readFileSync(config.modelsStatePath, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.models) ? parsed.models : [];
    for (const m of list) {
      if (typeof m === 'string' && m && !seen.has(m)) { seen.add(m); observed.push(m); }
    }
    if (observed.length) log.info('-', 'models: loaded state', { count: observed.length, path: config.modelsStatePath });
  } catch (e) {
    if (e.code !== 'ENOENT') log.warn('-', 'models: state load failed', { err: String(e).slice(0, 160), path: config.modelsStatePath });
  }
}

function persist() {
  try {
    const tmp = `${config.modelsStatePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ models: observed, updated_at: new Date().toISOString() }, null, 2));
    fs.renameSync(tmp, config.modelsStatePath); // 原子替换，避免半写文件
  } catch (e) {
    // 持久化失败不致命：内存注册表仍可用，只是重启后可能冷启动
    log.warn('-', 'models: state persist failed', { err: String(e).slice(0, 160), path: config.modelsStatePath });
  }
}

// 观察一个上游回显的模型名。首次见到才登记 + 落盘（后续命中直接返回）。
export function observe(model) {
  if (typeof model !== 'string') return;
  const m = model.trim();
  if (!m || m === 'unknown') return;
  if (!loaded) load();
  if (seen.has(m)) return;
  seen.add(m);
  observed.push(m);
  log.info('-', 'models: discovered upstream model', { model: m });
  persist();
}

// /v1/models 的模型列表：云端清单 > 嗅探名 > PROXY_MODELS。
export function list() {
  const fromCatalog = catalogList();
  if (fromCatalog.length) return fromCatalog;
  if (!loaded) load();
  return observed.length ? [...observed] : [...config.models];
}

// 快照：供调试/测试观察列表来源。
export function snapshot() {
  const fromCatalog = catalogList();
  if (!loaded) load();
  const source = fromCatalog.length ? 'catalog' : observed.length ? 'upstream' : 'configured';
  return { source, catalog: fromCatalog, observed: [...observed], fallback: [...config.models] };
}
