// src/catalog.mjs 单元测试：cli 子集优先 / 去重过滤 / 请求头与落盘 / 与 models.mjs 的优先级
// 运行：node --test test/catalog.test.mjs
//
// 全部打本地 mock，不碰真实云端接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rmSync, readFileSync, existsSync } from 'node:fs';

const MOCK_PORT = 19121;
const CATALOG_STATE = join(tmpdir(), `cnb2api-catalog-unit-${process.pid}.json`);
const MODELS_STATE = join(tmpdir(), `cnb2api-models-unit-${process.pid}.json`);

// config.mjs 在 import 时就 fail-fast 校验必需 env，故先注入再动态 import。
process.env.PROXY_KEY = 'test-key';
process.env.CNB_TOKEN = 'test-token';
process.env.CNB_REPO_SLUG = 'test/repo';
process.env.PROXY_MODELS = 'fallback-a,fallback-b';
process.env.PROXY_MODELS_STATE = MODELS_STATE;
process.env.PROXY_CATALOG_ENDPOINT = `http://127.0.0.1:${MOCK_PORT}/-/ai-ide`;
process.env.PROXY_CATALOG_TOKEN = 'catalog-token';
process.env.PROXY_CATALOG_REPOS = 'https://cnb.cool/test/repo';
process.env.PROXY_CATALOG_STATE = CATALOG_STATE;
process.env.ACC_USER_ID = '42@cnb';

const ALL_MODELS = [
  { id: 'deepseek-v4-flash' }, { id: 'deepseek-v4.1-flash' }, { id: 'glm-5.3-flash' },
  { id: 'glm-5.3-flashx' }, { id: 'hy3' }, { id: 'hy4-preview' },
  { id: 'step-5-preview' }, { id: 'space-bunny' }, { id: 'mimo-v2.6-pro' },
  { id: 'minimax-m3.1-flash' },
];
// IDE 那一份：9 个，故意带上重复 / 空白 / 非字符串，验证去重与过滤
const CLI_MODELS = ['hy4-preview', 'hy3', 'deepseek-v4.1-flash', 'step-5-preview', 'glm-5.3-flash',
  'glm-5.3-flashx', 'space-bunny', 'minimax-m3.1-flash', 'mimo-v2.6-pro',
  'hy3', '   ', 42, null];

const mock = { withCli: true, lastReq: null };
const server = http.createServer((req, res) => {
  mock.lastReq = { url: req.url, headers: req.headers };
  const data = {
    models: ALL_MODELS,
    agents: mock.withCli ? [{ name: 'cli', modelTags: ['craft'], models: CLI_MODELS }] : [{ name: 'other', models: ['x'] }],
  };
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ code: 0, msg: 'OK', data }));
});

const catalog = await import('../src/catalog.mjs');
const models = await import('../src/models.mjs');

test.before(async () => {
  rmSync(CATALOG_STATE, { force: true });
  rmSync(MODELS_STATE, { force: true });
  await new Promise((r) => server.listen(MOCK_PORT, r));
});

test.after(() => {
  server.close();
  rmSync(CATALOG_STATE, { force: true });
  rmSync(MODELS_STATE, { force: true });
});

test('cli 子集优先：取 agents[cli].models，并去重 / 过滤空值与非字符串', async () => {
  const list = await catalog.refresh();
  assert.deepEqual(list, [
    'hy4-preview', 'hy3', 'deepseek-v4.1-flash', 'step-5-preview', 'glm-5.3-flash',
    'glm-5.3-flashx', 'space-bunny', 'minimax-m3.1-flash', 'mimo-v2.6-pro',
  ]);
  assert.equal(list.length, 9, 'IDE 可见的 cli 子集应为 9 个');
  assert.deepEqual(catalog.list(), list);
});

test('请求 URL 与 IDE 同款请求头（UA / x-product / x-user-id / Bearer），并原子落盘', async () => {
  await catalog.refresh();
  const { url, headers } = mock.lastReq;
  assert.ok(url.startsWith('/-/ai-ide/v3/config?repos='), url);
  assert.ok(url.includes(encodeURIComponent('https://cnb.cool/test/repo')), url);
  const ua = headers['user-agent'];
  assert.ok(ua.startsWith('CLI/') && ua.includes(' CodeBuddy/'), `UA must be "CLI/<ver> CodeBuddy/<ver>", got ${ua}`);
  assert.equal(headers['x-product'], 'SaaS');
  assert.equal(headers['x-user-id'], '42@cnb');
  assert.equal(headers.authorization, 'Bearer catalog-token');

  assert.ok(existsSync(CATALOG_STATE), 'state file should be written');
  const saved = JSON.parse(readFileSync(CATALOG_STATE, 'utf8'));
  assert.deepEqual(saved.models, catalog.list());
  assert.equal(typeof saved.fetched_at, 'string');
});

test('与 models.mjs 联动：云端清单优先于嗅探名与 PROXY_MODELS', () => {
  models.observe('some-sniffed-model'); // 嗅探到别的名字也不该抢占清单
  assert.deepEqual(models.list(), catalog.list());
  assert.equal(models.snapshot().source, 'catalog');
  assert.deepEqual(models.snapshot().fallback, ['fallback-a', 'fallback-b']);
});

test('无 cli agent 时回退全量 data.models（同样去重）', async () => {
  mock.withCli = false;
  const list = await catalog.refresh();
  assert.equal(list.length, 10);
  assert.deepEqual(list, ALL_MODELS.map((m) => m.id));
  assert.equal(new Set(list).size, list.length);
  mock.withCli = true;
});
