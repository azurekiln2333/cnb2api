// 测试：面板可控的按请求上游选择（x-cnb2api-upstream-mode → x-cnb2api-upstream-mode-applied）
// 运行：node --test test/upstream-mode.test.mjs
// 全部本地 mock：classic / ide / ide-404 三个上游，互不联网。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEY = 'test-key-upstream-mode';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APPLIED = 'x-cnb2api-upstream-mode-applied';

// 端口分配（避免与 proxy.test.mjs 的 191xx 段冲突）
const CLASSIC_PORT = 19201;
const IDE_PORT = 19202;
const IDE_404_PORT = 19203;
const ERROR_PORT = 19207;
const MAIN_PROXY_PORT = 19204;      // 默认 classic，可被请求头切到 ide
const DEGRADE_PROXY_PORT = 19205;   // 无 ideUrl：请求头 ide 必须降级而不是 4xx
const FALLBACK_PROXY_PORT = 19206;  // ide 主上游 404 → 回退 classic
const ERROR_PROXY_PORT = 19208;     // 主上游 500（无回退）：错误响应也要带 applied 头

// ---- mock 上游：SSE 响应，内容带上游身份，便于断言「实际打到哪个上游」 ----
function mockUpstream(port, { content, status = 200 }) {
  const state = { hits: 0 };
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      state.hits += 1;
      if (status !== 200) {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: `mock ${status}` } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-mock', model: `${content}-model`, choices: [{ index: 0, delta: { role: 'assistant', content } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return { server, state, port };
}

const classicMock = mockUpstream(CLASSIC_PORT, { content: 'from-classic' });
const ideMock = mockUpstream(IDE_PORT, { content: 'from-ide' });
const ide404Mock = mockUpstream(IDE_404_PORT, { content: 'from-ide-404', status: 404 });
const errorMock = mockUpstream(ERROR_PORT, { content: 'from-error', status: 500 });

async function waitPort(port, timeoutMs = 5000) {
  const t0 = Date.now();
  for (;;) {
    try { await fetch(`http://127.0.0.1:${port}/health`); return; } catch {}
    if (Date.now() - t0 > timeoutMs) throw new Error(`port ${port} not up`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function startProxy(port, env = {}) {
  return spawn(process.execPath, ['src/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PROXY_PORT: String(port),
      PROXY_KEY: KEY,
      CNB_REPO_SLUG: 'test/repo',
      CNB_TOKEN: 'test-token',
      PROXY_CATALOG_DISABLED: '1',
      PROXY_MODELS_STATE: join(tmpdir(), `cnb2api-models-upstream-${port}-${process.pid}.json`),
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

let mainProxy;
let degradeProxy;
let fallbackProxy;
let errorProxy;

test.before(async () => {
  for (const m of [classicMock, ideMock, ide404Mock, errorMock]) {
    await new Promise((r) => m.server.listen(m.port, r));
  }
  // 默认 classic（请求头可切 ide）：两个 mock 都在，才能验证 classic/auto/ide 三种头
  mainProxy = startProxy(MAIN_PROXY_PORT, {
    PROXY_UPSTREAM_MODE: 'classic',
    UPSTREAM_OVERRIDE: `http://127.0.0.1:${CLASSIC_PORT}`,
    UPSTREAM_IDE_OVERRIDE: `http://127.0.0.1:${IDE_PORT}`,
  });
  // 只有 classic 端点（没有 ACC_PRODUCT_CONFIG_V2 / UPSTREAM_IDE_OVERRIDE）
  degradeProxy = startProxy(DEGRADE_PROXY_PORT, {
    UPSTREAM_OVERRIDE: `http://127.0.0.1:${CLASSIC_PORT}`,
  });
  // ide 主上游恒 404 → 回退 classic
  fallbackProxy = startProxy(FALLBACK_PROXY_PORT, {
    PROXY_UPSTREAM_MODE: 'auto',
    UPSTREAM_OVERRIDE: `http://127.0.0.1:${CLASSIC_PORT}`,
    UPSTREAM_IDE_OVERRIDE: `http://127.0.0.1:${IDE_404_PORT}`,
  });
  // 主上游恒 500、无回退：验证上游错误响应也带 applied 头
  errorProxy = startProxy(ERROR_PROXY_PORT, {
    UPSTREAM_OVERRIDE: `http://127.0.0.1:${ERROR_PORT}`,
  });
  await Promise.all([waitPort(MAIN_PROXY_PORT), waitPort(DEGRADE_PROXY_PORT), waitPort(FALLBACK_PROXY_PORT), waitPort(ERROR_PROXY_PORT)]);
});

test.after(() => {
  for (const p of [mainProxy, degradeProxy, fallbackProxy, errorProxy]) p?.kill('SIGTERM');
  for (const m of [classicMock, ideMock, ide404Mock, errorMock]) m.server.close();
});

function chat(port, payload, headers = {}) {
  return fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(payload),
  });
}

const BODY = { model: 'mock-model', messages: [{ role: 'user', content: 'hi' }], stream: false };

test('无请求头 → 启动默认上游（classic），applied=classic', async () => {
  const r = await chat(MAIN_PROXY_PORT, BODY);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'classic');
  const j = await r.json();
  assert.equal(j.choices[0].message.content, 'from-classic');
});

test('请求头 classic → classic 上游，applied=classic', async () => {
  const before = { classic: classicMock.state.hits, ide: ideMock.state.hits };
  const r = await chat(MAIN_PROXY_PORT, BODY, { 'x-cnb2api-upstream-mode': 'classic' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'classic');
  assert.equal((await r.json()).choices[0].message.content, 'from-classic');
  assert.equal(classicMock.state.hits, before.classic + 1);
  assert.equal(ideMock.state.hits, before.ide, 'ide upstream must not be touched');
});

test('请求头 ide → ide 上游，applied=ide', async () => {
  const before = { classic: classicMock.state.hits, ide: ideMock.state.hits };
  const r = await chat(MAIN_PROXY_PORT, BODY, { 'x-cnb2api-upstream-mode': 'ide' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'ide');
  assert.equal((await r.json()).choices[0].message.content, 'from-ide');
  assert.equal(ideMock.state.hits, before.ide + 1);
  assert.equal(classicMock.state.hits, before.classic, 'classic upstream must not be touched');
});

test('请求头 auto → 有 ideUrl 时走 ide，applied=ide', async () => {
  const r = await chat(MAIN_PROXY_PORT, BODY, { 'x-cnb2api-upstream-mode': 'auto' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'ide');
  assert.equal((await r.json()).choices[0].message.content, 'from-ide');
});

test('请求头大小写/空白不敏感（" IDE " → ide）', async () => {
  const r = await chat(MAIN_PROXY_PORT, BODY, { 'x-cnb2api-upstream-mode': '  IDE  ' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'ide');
});

test('流式响应同样带 applied 头', async () => {
  const r = await chat(MAIN_PROXY_PORT, { ...BODY, stream: true }, { 'x-cnb2api-upstream-mode': 'ide' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'ide');
  const text = await r.text();
  assert.ok(text.includes('from-ide'));
  assert.ok(text.includes('[DONE]'));
});

test('非法请求头值 → 回落启动默认，不 4xx', async () => {
  for (const value of ['nonsense', 'classic-typo', 'AUTO1', 'ide,classic']) {
    const r = await chat(MAIN_PROXY_PORT, BODY, { 'x-cnb2api-upstream-mode': value });
    assert.equal(r.status, 200, `value=${JSON.stringify(value)} must not 4xx`);
    assert.equal(r.headers.get(APPLIED), 'classic', `value=${JSON.stringify(value)} must use the default upstream`);
    await r.text();
  }
});

test('工作区没有 ideUrl 时请求头 ide → 降级 classic，200 且不 4xx', async () => {
  const r = await chat(DEGRADE_PROXY_PORT, BODY, { 'x-cnb2api-upstream-mode': 'ide' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'classic');
  assert.equal((await r.json()).choices[0].message.content, 'from-classic');
});

test('工作区没有 ideUrl 时请求头 auto → classic，applied=classic', async () => {
  const r = await chat(DEGRADE_PROXY_PORT, BODY, { 'x-cnb2api-upstream-mode': 'auto' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'classic');
  await r.text();
});

test('ide 主上游 404 → 回退 classic，applied=classic', async () => {
  const before = { ide404: ide404Mock.state.hits, classic: classicMock.state.hits };
  const r = await chat(FALLBACK_PROXY_PORT, BODY, { 'x-cnb2api-upstream-mode': 'ide' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'classic', 'fallback must report the upstream that produced the response');
  assert.equal((await r.json()).choices[0].message.content, 'from-classic');
  assert.equal(ide404Mock.state.hits, before.ide404 + 1);
  assert.equal(classicMock.state.hits, before.classic + 1);
});

test('/v1/messages 也按请求头选上游，并带 applied 头', async () => {
  const r = await fetch(`http://127.0.0.1:${MAIN_PROXY_PORT}/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': KEY, 'Content-Type': 'application/json', 'x-cnb2api-upstream-mode': 'ide' },
    body: JSON.stringify({ model: 'mock-model', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get(APPLIED), 'ide');
  const j = await r.json();
  assert.equal(j.type, 'message');
  assert.equal(j.content[0].text, 'from-ide');
});

test('上游错误响应同样带 applied 头（面板据此判断命中上游）', async () => {
  const r = await chat(ERROR_PROXY_PORT, BODY, { 'x-cnb2api-upstream-mode': 'classic' });
  assert.equal(r.status, 500, 'upstream error must be passed through, not masked');
  assert.equal(r.headers.get(APPLIED), 'classic', 'error responses must still report the upstream used');
  assert.equal((await r.json()).error.message, 'mock 500');
});

test('无请求头时 500 上游也带 applied 头（老客户端行为不受影响）', async () => {
  const r = await chat(ERROR_PROXY_PORT, BODY);
  assert.equal(r.status, 500);
  assert.equal(r.headers.get(APPLIED), 'classic');
  await r.text();
});
