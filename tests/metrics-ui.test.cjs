const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../dicts/metrics.js'), 'utf8');
const A = '12345678-1234-1234-1234-123456789abc';
const B = 'abcdefab-abcd-abcd-abcd-abcdefabcdef';
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness(id = A, opts = {}) {
  const {
    unsupported = false,
    protocol = '',
    fetch = null,
    webFrame = null,
    appConfig = null,
  } = opts;
  class Target {
    constructor() { this.events = new Map(); }
    addEventListener(name, fn) { this.events.set(name, [...(this.events.get(name) || []), fn]); }
    removeEventListener(name, fn) { this.events.set(name, (this.events.get(name) || []).filter(item => item !== fn)); }
    fire(name, event = {}) { for (const fn of this.events.get(name) || []) fn(event); }
  }
  class Element extends Target {
    constructor(tag = 'div') {
      super(); this.tagName = tag; this.children = []; this.attrs = {}; this.style = {};
      this.parentElement = null; this._text = ''; this.offsetWidth = 100; this.offsetHeight = 160;
    }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set textContent(value) { this.replaceChildren(); this._text = String(value); }
    get firstElementChild() { return this.children[0]; }
    get isConnected() { return this === body || !!this.parentElement?.isConnected; }
    appendChild(child) { child.remove(); child.parentElement = this; this.children.push(child); return child; }
    remove() {
      if (this.parentElement) this.parentElement.children.splice(this.parentElement.children.indexOf(this), 1);
      this.parentElement = null;
    }
    replaceChildren() { for (const child of this.children) child.parentElement = null; this.children = []; this._text = ''; }
    setAttribute(key, value) { this.attrs[key] = String(value); }
    getAttribute(key) { return this.attrs[key] ?? null; }
    removeAttribute(key) { delete this.attrs[key]; }
    getBoundingClientRect() { return { left: 30, top: 500, bottom: 522 }; }
    querySelector(selector) { return selector === '.agy-composer-footer' ? this.children.find(child => child.className === 'agy-composer-footer') : null; }
    querySelectorAll() { return []; }
    closest() { return null; }
    contains(node) { return node === this || this.children.some(child => child.contains(node)); }
  }
  const body = new Element('body'), document = new Target(), window = new Target();
  document.body = body; document.hidden = false;
  document.createElement = tag => new Element(tag);
  function find(root, id) { return root.id === id ? root : root.children.map(child => find(child, id)).find(Boolean); }
  document.getElementById = id => find(body, id);
  document.querySelector = () => null;
  window.location = { pathname: id ? '/c/' + id : '/', search: '', protocol };
  if (appConfig) window.__APP_CONFIG__ = appConfig;
  window.innerWidth = 1000; window.innerHeight = 800;
  const timers = new Map(), requests = [], observers = [];
  let nextTimer = 0;
  const contextGlobals = { document, window, URLSearchParams, AbortController: globalThis.AbortController, metricsCss: '',
    setTimeout(fn, delay) { timers.set(++nextTimer, { fn, delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; observers.push(this); }
      observe() {} disconnect() { this.disconnected = true; }
    },
    require() {
      if (unsupported) throw new Error('unsupported');
      return {
        ipcRenderer: { invoke(channel, id) {
          assert.equal(channel, 'agzh:metrics');
          return new Promise((resolve, reject) => requests.push({ id, resolve, reject }));
        } },
        ...(webFrame ? { webFrame } : {}),
      };
    },
  };
  if (fetch) contextGlobals.fetch = fetch;
  const context = vm.createContext(contextGlobals);
  function composer() {
    const old = document.getElementById('antigravity.agentSidePanelInputBox'); if (old) old.remove();
    const box = body.appendChild(new Element()); box.id = 'antigravity.agentSidePanelInputBox';
    const row = box.appendChild(new Element()); row.className = 'agy-composer-footer';
    row.appendChild(new Element()).appendChild(new Element()); row.appendChild(new Element());
    return row;
  }
  let row = composer();
  vm.runInContext(source + '\ninitMetrics();', context);
  return { context, document, window, requests, timers, observers, get row() { return row; },
    composer() { row = composer(); return row; },
    get pill() { return document.getElementById('ag-live-metrics-pill'); },
    get tooltip() { return document.getElementById('ag-live-metrics-tooltip'); },
    route(id) { window.location.pathname = id ? '/c/' + id : '/'; observers[0].callback([{ target: body }]); },
    flush(delay) {
      for (const [id, timer] of [...timers]) if (timer.delay === delay) { timers.delete(id); timer.fn(); }
    },
  };
}
function metrics(id = A, extra = {}) {
  return { cascadeId: id, hasData: true, model: null,
    last: { idx: 0, inTok: 2000, outTok: 100, cacheRead: 1000, thinkTok: 40, respTok: 60, ttft: 0.5, stream: 2, ctx: 3000, tps: 50, e2eTps: 40, model: null },
    total: { inTok: 2000, cacheRead: 1000, outTok: 100, thinkTok: 40, respTok: 60, calls: 1, userTurns: 1, lastStepIdx: 0 },
    turn: { steps: 1, outTok: 100, thinkTok: 40, respTok: 60, duration: 2.5 },
    ...extra };
}

test('strict conversation UUIDs and query routes are normalized', () => {
  const h = harness('');
  assert.equal(h.context.metricsCascadeId({ pathname: '/c/' + A.toUpperCase(), search: '' }), A);
  assert.equal(h.context.metricsCascadeId({ pathname: '/', search: '?cascadeId=' + B }), B);
  for (const pathname of ['/c/' + '-'.repeat(36), '/c/' + A + '/other', '/c/not-a-uuid']) {
    assert.equal(h.context.metricsCascadeId({ pathname, search: '' }), '');
  }
});

test('home and empty data stay hidden, route responses never leak across conversations', async () => {
  const h = harness(''); await settle(); assert.equal(h.requests.length, 0);
  h.route(A); await settle(); assert.equal(h.requests.length, 1);
  h.route(B); h.flush(2500); await settle(); assert.equal(h.requests.length, 1);
  h.requests[0].resolve(metrics(A)); await settle();
  assert.equal(h.pill, undefined); assert.equal(h.requests[1].id, B);
  h.requests[1].resolve(metrics(B)); await settle(); assert.equal(h.pill.style.display, 'inline-flex');
  h.route(A); assert.equal(h.pill.style.display, 'none'); await settle();
  h.requests[2].resolve({ cascadeId: A, hasData: false }); await settle(); assert.equal(h.pill.style.display, 'none');
  h.route(''); assert.equal(h.pill.style.display, 'none');
});

test('capsule stays inline across composer replacement and toggles details on click without hover popups', async () => {
  const h = harness(); await settle(); h.requests[0].resolve(metrics()); await settle();
  assert.equal(h.row.getAttribute('data-ag-row-mode'), 'middle');
  assert.match(h.pill.textContent, /50 tok\/s/);
  assert.match(h.pill.textContent, /首字 0\.5 秒/);
  assert.match(h.pill.textContent, /输出 100/);
  assert.doesNotMatch(h.pill.textContent, /上下文|256k/);
  assert.match(h.tooltip.textContent, /上下文 \/ 模型上限/);
  assert.match(h.tooltip.textContent, /3,000 \/ 未知/);
  assert.match(h.tooltip.textContent, /33\.3%/);
  h.pill.fire('mouseenter'); h.pill.fire('focus');
  assert.equal(h.tooltip.getAttribute('data-visible'), null);
  assert.equal(h.pill.getAttribute('aria-expanded'), 'false');
  h.pill.fire('click');
  assert.equal(h.tooltip.getAttribute('data-visible'), '1');
  assert.equal(h.pill.getAttribute('aria-expanded'), 'true');
  h.document.fire('pointerdown', { target: h.tooltip });
  assert.equal(h.tooltip.getAttribute('data-visible'), '1');
  h.document.fire('pointerdown', { target: h.document.body });
  assert.equal(h.tooltip.getAttribute('data-visible'), null);
  assert.equal(h.pill.getAttribute('aria-expanded'), 'false');
  h.pill.fire('keydown', { key: 'Enter', preventDefault() {} });
  assert.equal(h.tooltip.getAttribute('data-visible'), '1');
  h.window.fire('keydown', { key: 'Escape' }); assert.equal(h.tooltip.getAttribute('data-visible'), null);
  h.pill.fire('click'); assert.equal(h.tooltip.getAttribute('data-visible'), '1');
  h.document.fire('pointerdown', { target: h.pill });
  assert.equal(h.tooltip.getAttribute('data-visible'), '1');
  h.pill.fire('click'); assert.equal(h.tooltip.getAttribute('data-visible'), null);
  h.pill.fire('keydown', { key: ' ', preventDefault() {} });
  assert.equal(h.tooltip.getAttribute('data-visible'), '1');
  h.pill.fire('click'); assert.equal(h.tooltip.getAttribute('data-visible'), null);
  h.composer(); h.observers[0].callback([{ target: h.document.body }]); h.flush(80);
  assert.equal(h.row.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(h.pill.parentElement, h.row.children[0]);
  assert.equal(h.requests.length, 1);
});

test('hidden windows pause polls and unload disconnects resources', async () => {
  const h = harness(); await settle();
  h.document.hidden = true; h.document.fire('visibilitychange'); assert.equal(h.timers.size, 0);
  h.requests[0].resolve(metrics()); await settle(); assert.equal(h.pill, undefined);
  h.document.hidden = false; h.document.fire('visibilitychange'); await settle(); assert.equal(h.requests.length, 2);
  h.requests[1].resolve(metrics()); await settle();
  h.window.fire('unload'); assert.equal(h.timers.size, 0); assert.equal(h.observers[0].disconnected, true);
  assert.equal(h.document.events.get('pointerdown').length, 0);
  assert.equal(h.pill, undefined);
});

test('IPC and unsupported errors remain visible and error text is never parsed as HTML', async () => {
  const h = harness(); await settle(); h.requests[0].reject(new Error('<img src=x>')); await settle();
  assert.equal(h.pill.textContent, '指标暂不可用'); assert.match(h.tooltip.textContent, /<img src=x>/);
  assert.equal(h.tooltip.children[1].children.length, 0);
  const unsupported = harness(A, { unsupported: true });
  assert.equal(unsupported.pill.textContent, '指标暂不可用');
  assert.match(unsupported.tooltip.textContent, /不支持指标通信/);
});

test('handles null cascadeId safely and ignores own pill DOM mutations', async () => {
  const h = harness();
  await settle();
  h.requests[0].resolve({ cascadeId: null, hasData: false });
  await settle();
  assert.equal(h.pill.textContent, '指标暂不可用');
  assert.match(h.tooltip.textContent, /指标响应与当前会话不一致/);

  const beforeTimers = h.timers.size;
  h.observers[0].callback([{ target: h.row.children[0], addedNodes: [h.pill], removedNodes: [] }]);
  assert.equal(h.timers.size, beforeTimers);
});

function mockRpcResponse(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return data; } };
}

test('uses language server metrics when local SQLite or IPC fails, and clears the warning on recovery', async () => {
  const h = harness(A, {
    protocol: 'https:', appConfig: { csrfToken: 'fixture' },
    async fetch(url) {
      if (!url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) return mockRpcResponse({});
      return mockRpcResponse({ generatorMetadata: [{ chatModel: {
        usage: { inputTokens: 2000, outputTokens: 100 }, streamingDuration: '2s',
      } }] });
    },
  });
  await settle();
  h.requests[0].resolve({ cascadeId: A, hasData: false, error: '数据库无法读取' });
  await settle();
  assert.match(h.pill.textContent, /50 tok\/s/);
  assert.match(h.tooltip.textContent, /本地会话指标读取失败.*数据库无法读取/);
  assert.doesNotMatch(h.tooltip.textContent, /本轮统计/);

  h.flush(2500); await settle();
  h.requests[1].reject(new Error('连接断开'));
  await settle();
  assert.match(h.pill.textContent, /50 tok\/s/);
  assert.match(h.tooltip.textContent, /连接断开/);

  h.flush(2500); await settle();
  h.requests[2].resolve(metrics());
  await settle();
  assert.doesNotMatch(h.tooltip.textContent, /连接断开|读取失败/);
  assert.match(h.tooltip.textContent, /本轮统计/);
});

test('keeps a known context limit for the same model but drops it on model switch', async () => {
  let firstPoll = true;
  const h = harness(A, {
    protocol: 'https:', appConfig: { csrfToken: 'fixture' },
    async fetch(url) {
      if (firstPoll && url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        return mockRpcResponse({ generatorMetadata: [{ chatModel: {
          modelDisplayName: 'Model A', chatStartMetadata: { contextWindowMetadata: { maxContextTokens: 1000000 } },
        } }] });
      }
      return mockRpcResponse({});
    },
  });
  const last = metrics().last;
  async function resolvePoll(request, idx, model, ctx) {
    await settle();
    h.requests[request].resolve(metrics(A, { last: { ...last, idx, model, ctx } }));
    await settle();
  }
  await resolvePoll(0, 0, 'Model A', 800000);
  assert.match(h.pill.textContent, /80%/);
  firstPoll = false;
  h.flush(2500);
  await resolvePoll(1, 1, 'Model A', 900000);
  assert.match(h.pill.textContent, /90%/);
  h.flush(2500);
  await resolvePoll(2, 2, 'Model B', 450000);
  assert.doesNotMatch(h.pill.textContent, /%/);
  assert.equal(h.pill.getAttribute('data-state'), null);
  assert.match(h.tooltip.textContent, /450,000 \/ 未知/);
});

test('SSH without a local DB retries trailing steps and clears errors on new activity', async () => {
  const offsets = [];
  const error = { errorMessage: { error: { shortError: '401 invalid credentials' } } };
  const steps = [{ userInput: {} }, error];
  const h = harness(A, {
    protocol: 'https:', appConfig: { csrfToken: 'fixture' },
    async fetch(url, init) {
      if (!url.endsWith('/GetCascadeTrajectorySteps')) return mockRpcResponse({});
      const { stepOffset } = JSON.parse(init.body);
      offsets.push(stepOffset);
      if (offsets.length === 1) return mockRpcResponse({}, 503);
      return mockRpcResponse({ steps: steps.slice(stepOffset) });
    },
  });
  async function resolvePoll(request) {
    await settle();
    h.requests[request].resolve({ cascadeId: A, hasData: false });
    await settle();
  }
  await resolvePoll(0);
  assert.equal(h.pill, undefined);
  h.flush(2500);
  await resolvePoll(1);
  assert.deepEqual(offsets, [0, 0]);
  assert.match(h.pill.textContent, /认证异常/);
  steps.push({ userInput: {} });
  h.flush(2500);
  await resolvePoll(2);
  assert.equal(h.pill.style.display, 'none');
});

test('breaks 256k ceiling via LanguageServer RPC, maps model quota via webFrame CSRF, and sets threshold states', async () => {
  const rpcCalls = [];
  let ctxIn = 700000;
  const h = harness(A, {
    protocol: 'https:',
    webFrame: { async executeJavaScript(expr) {
      assert.match(expr, /csrfToken/);
      return 'csrf-webframe-1';
    } },
    async fetch(url, init) {
      rpcCalls.push({ url, csrf: init.headers['x-codeium-csrf-token'], body: JSON.parse(init.body) });
      if (url.endsWith('/GetUserStatus')) {
        return mockRpcResponse({
          userStatus: { cascadeModelConfigData: { clientModelConfigs: [
            {
              label: 'Gemini 4 Pro (High)',
              modelOrAlias: { model: 'MODEL_PLACEHOLDER_M37' },
              quotaInfo: { remainingFraction: 0.425, resetTime: '2026-11-14T10:30:00Z' },
            },
          ] } },
        });
      }
      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        return mockRpcResponse({
          generatorMetadata: [{
            stepIndices: [1],
            chatModel: {
              model: 'MODEL_PLACEHOLDER_M37',
              usage: { inputTokens: String(ctxIn), cacheReadTokens: '60000', outputTokens: '120', thinkingOutputTokens: '40', responseOutputTokens: '80' },
              timeToFirstToken: '0.5s',
              streamingDuration: '2s',
              chatStartMetadata: { contextWindowMetadata: { maxContextTokens: '1000000', estimatedTokensUsed: String(ctxIn + 60000) } },
            },
          }],
        });
      }
      throw new Error('unexpected rpc ' + url);
    },
  });

  await settle();
  h.requests[0].resolve(metrics(A));
  await settle();
  await settle();

  assert.equal(rpcCalls[0].csrf, 'csrf-webframe-1');
  assert.equal(h.pill.getAttribute('data-state'), 'warn');
  assert.match(h.pill.textContent, /60 tok\/s/);
  assert.match(h.pill.textContent, /76%/);
  assert.doesNotMatch(h.tooltip.textContent, /MODEL_PLACEHOLDER_M37|当前模型|剩余可用空间/);
  assert.match(h.tooltip.textContent, /最新调用 · #1/);
  assert.match(h.tooltip.textContent, /模型配额/);
  assert.match(h.tooltip.textContent, /剩余 42\.5% · .* 重置/);
  assert.match(h.tooltip.textContent, /760,000 \/ 1,000,000 \(76%\)/);
  assert.match(h.tooltip.textContent, /2,000 \/ 1,000 \(33\.3%\)/);

  ctxIn = 860000;
  h.flush(2500);
  await settle();
  h.requests[1].resolve(metrics(A));
  await settle();
  await settle();
  assert.equal(h.pill.getAttribute('data-state'), 'danger');
  assert.match(h.pill.textContent, /92%/);
});

test('classifies request failures safely and preserves last valid context across non-overflow errors', async () => {
  let step2 = false;
  const h = harness(A, {
    protocol: 'https:',
    appConfig: { csrfToken: 'csrf-main' },
    async fetch(url) {
      if (url.endsWith('/GetUserStatus')) {
        return mockRpcResponse({
          userStatus: { cascadeModelConfigData: { clientModelConfigs: [
            { label: 'Claude Opus 4.6', modelId: 'claude-opus-4-6', quotaInfo: { remainingFraction: 0.8, resetTime: '2026-11-14T10:30:00Z' } },
          ] } },
        });
      }
      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        const rows = [{
          stepIndices: [1],
          chatModel: {
            modelDisplayName: 'Claude Opus 4.6',
            usage: { inputTokens: '2000', cacheReadTokens: '1000', outputTokens: '100' },
            timeToFirstToken: '0.5s',
            streamingDuration: '2s',
            chatStartMetadata: { contextWindowMetadata: { maxContextTokens: '512000' } },
          },
        }];
        if (step2) {
          rows.push({
            stepIndices: [2],
            chatModel: {
              modelDisplayName: 'Claude Opus 4.6',
              retryInfos: [{ error: '<script>alert(1)</script> 429 Too Many Requests retry in 8s' }],
            },
          });
        }
        return mockRpcResponse({ generatorMetadata: rows });
      }
      return mockRpcResponse({});
    },
  });

  const classify = h.context.classifyRequestError;
  const overflow = classify('input token count exceeds maximum context length allowed 1048576');
  assert.equal(overflow.kind, 'context_overflow');
  assert.equal(overflow.serviceLimit, 1048576);
  assert.equal(overflow.severity, 'danger');
  assert.equal(classify('Post https://example.com/api: context deadline exceeded (Client.Timeout)').kind, 'network_error');
  const limited = classify('rate limit exceeded, retry in 12.5s');
  assert.equal(limited.kind, 'rate_limited');
  assert.equal(limited.retryAfterSec, 12.5);
  assert.equal(limited.pillText, '限流 13s');
  assert.equal(classify('HTTP 403 PERMISSION_DENIED').kind, 'auth_error');
  assert.equal(classify('context canceled by user').kind, 'canceled');
  assert.equal(classify('RESOURCE_EXHAUSTED', 'Claude Opus', { label: 'Claude Opus', remainingFraction: 0, resetTime: '2026-11-14T10:30:00Z' }).kind, 'quota_exhausted');

  await settle();
  h.requests[0].resolve(metrics(A));
  await settle();
  await settle();
  assert.equal(h.pill.getAttribute('data-state'), null);

  step2 = true;
  h.flush(2500);
  await settle();
  h.requests[1].resolve(metrics(A));
  await settle();
  await settle();

  assert.equal(h.pill.getAttribute('data-state'), 'warn');
  assert.match(h.pill.textContent, /限流 8s/);
  assert.match(h.pill.textContent, /1%/);
  assert.match(h.tooltip.textContent, /异常诊断 · 请求限流/);
  assert.match(h.tooltip.textContent, /已保留最近一次有效上下文读数/);
  assert.match(h.tooltip.textContent, /3,000 \/ 512,000/);
  assert.match(h.tooltip.textContent, /<script>alert\(1\)<\/script>/);
  const alertBox = h.tooltip.children.find(node => node.className === 'ag-tt-alert');
  assert.ok(alertBox);
  for (const child of alertBox.children) assert.equal(child.children.length, 0);
});

test('detects trailing step errors, clears on new activity, supports SSH remote fallback, and aborts in-flight RPC fetches', async () => {
  let phase = 1;
  const h = harness(A, {
    protocol: 'https:',
    appConfig: { csrfToken: 'csrf-step' },
    async fetch(url, init) {
      if (url.endsWith('/GetUserStatus')) return mockRpcResponse({});
      if (url.endsWith('/GetCascadeTrajectoryGeneratorMetadata')) {
        assert.equal(typeof init.body, 'string');
        return mockRpcResponse({
          generatorMetadata: [
            {
              stepIndices: [1],
              chatModel: {
                modelDisplayName: 'Gemini 4 Hydrogen',
                usage: { inputTokens: '1000', outputTokens: '50' },
                timeToFirstToken: '0.5s',
                streamingDuration: '1s',
                chatStartMetadata: { startStepIndex: 1, contextWindowMetadata: { maxContextTokens: '200000' } },
              },
            },
            {
              stepIndices: [2],
              chatModel: {
                modelDisplayName: 'Gemini 4 Hydrogen',
                usage: { inputTokens: '2000', cacheReadTokens: '1000', outputTokens: '150' },
                timeToFirstToken: '0.5s',
                streamingDuration: '2s',
                chatStartMetadata: { startStepIndex: 1, contextWindowMetadata: { maxContextTokens: '200000' } },
              },
            },
          ],
        });
      }
      if (url.endsWith('/GetCascadeTrajectorySteps')) {
        if (phase === 2) {
          return mockRpcResponse({
            steps: [{}, { userInput: {} }, { plannerResponse: {} }, { errorMessage: { error: { shortError: '503 Service Unavailable' } } }],
          });
        }
        return mockRpcResponse({
          steps: [{ userInput: {} }, { plannerResponse: {} }, { errorMessage: { error: { shortError: '503 Service Unavailable' } } }, { userInput: {} }],
        });
      }
      throw new Error('unexpected rpc ' + url);
    },
  });

  // Phase 1: SSH remote mode (local SQLite has no gen_metadata, only RPC provides usage + totals).
  await settle();
  h.requests[0].resolve({ cascadeId: A, hasData: false, lastStepIdx: 1 });
  await settle();
  await settle();
  assert.match(h.pill.textContent, /75 tok\/s·首字 0\.5 秒·输出 150·2%/);
  assert.match(h.tooltip.textContent, /2 \/ —/);
  assert.match(h.tooltip.textContent, /3,000 \/ 1,000/);

  // Phase 2: the latest step advances beyond the metadata and reveals the trailing error.
  phase = 2;
  h.flush(2500);
  await settle();
  h.requests[1].resolve({ cascadeId: A, hasData: false, lastStepIdx: 3 });
  await settle();
  await settle();
  assert.match(h.pill.textContent, /服务异常/);
  assert.match(h.tooltip.textContent, /异常诊断 · 服务受限/);

  // Phase 3: newer userInput supersedes errorMessage and clears alert.
  phase = 3;
  h.flush(2500);
  await settle();
  h.requests[2].resolve({ cascadeId: A, hasData: false, lastStepIdx: 4 });
  await settle();
  await settle();
  assert.doesNotMatch(h.pill.textContent, /服务异常/);
  assert.doesNotMatch(h.tooltip.textContent, /异常诊断/);

  // Phase 4: routing away aborts pending RPC fetch signals cleanly.
  const signals = [];
  const abortHarness = harness(A, {
    protocol: 'https:',
    appConfig: { csrfToken: 'csrf-abort' },
    fetch(url, init) {
      signals.push(init.signal);
      return new Promise(() => {});
    },
  });
  await settle();
  assert.ok(signals.length >= 1);
  assert.equal(signals[0].aborted, false);
  abortHarness.route(B);
  assert.equal(signals.every(sig => sig.aborted), true);
  abortHarness.window.fire('unload');
});
