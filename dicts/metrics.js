  function metricsCascadeId(location) {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const match = location.pathname.match(/\/c\/([^/]+)\/?$/i);
    const id = match ? match[1] : new URLSearchParams(location.search).get('cascadeId');
    return id && uuid.test(id) ? id.toLowerCase() : '';
  }

  function metricsNum(value) {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value.trim());
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    }
    return null;
  }

  function metricsSeconds(value) {
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : 0;
    if (typeof value === 'string') {
      const match = value.trim().match(/^([\d.]+)\s*s?$/i);
      if (match) {
        const parsed = parseFloat(match[1]);
        if (Number.isFinite(parsed) && parsed >= 0) return parsed;
      }
    }
    return 0;
  }

  function formatQuotaReset(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    const hh = String(date.getHours()).padStart(2, '0');
    const mm = String(date.getMinutes()).padStart(2, '0');
    const now = new Date();
    const sameDay = date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    return sameDay ? `${hh}:${mm}` : `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
  }

  function stripModelEffort(name) {
    return String(name || '')
      .toLowerCase()
      .replace(/\s*\((?:x?high|medium|low|minimal|reasoning)\)\s*$/i, '')
      .replace(/[-_ ](?:x?high|medium|low|minimal|trial)\b/gi, '')
      .trim();
  }

  function matchModelQuota(modelName, configs) {
    if (!modelName || !Array.isArray(configs) || !configs.length) return null;
    const target = String(modelName).toLowerCase().trim();
    const base = stripModelEffort(target);
    const candidateKeys = c => [c && c.modelId, c && c.modelOrAlias && c.modelOrAlias.model, c && c.label].filter(Boolean);
    let matched = configs.find(c => candidateKeys(c).some(k => String(k).toLowerCase().trim() === target));
    if (!matched && base) {
      matched = configs.find(c => candidateKeys(c).some(k => stripModelEffort(k) === base));
    }
    if (!matched && base.length >= 5) {
      matched = configs.find(c => candidateKeys(c).some(k => {
        const s = stripModelEffort(k);
        return s.length >= 5 && (s.includes(base) || base.includes(s));
      }));
    }
    if (!matched) return null;
    const qi = matched.quotaInfo || {};
    return {
      label: matched.label || matched.modelId || modelName,
      remainingFraction: typeof qi.remainingFraction === 'number' ? qi.remainingFraction : null,
      resetTime: qi.resetTime || null,
    };
  }

  function classifyRequestError(errorInput, modelName, quota) {
    const raw = String(errorInput || '').trim();
    if (!raw) return null;
    let diagnostic = raw.replace(/https?:\/\/[^\s"']+/g, '<API>').replace(/\s+/g, ' ').trim();
    if (diagnostic.length > 120) diagnostic = diagnostic.slice(0, 117) + '...';

    const isDeadlineTimeout = /context deadline exceeded|deadline exceeded|stream idle timeout/i.test(raw);
    if (!isDeadlineTimeout && /input token count exceeds|context\s*(?:window|length|tokens?|limit|size|capacity)?.{0,35}(?:exceed|too long)|maximum context length|prompt exceeds maximum context length|max_tokens exceeded/i.test(raw)) {
      const limitMatch = raw.match(/(?:allowed|limit(?:\s+of)?|length(?:\s+is|\s+of)?)\s*[:=]?\s*([\d,]+)/i);
      const serviceLimit = limitMatch ? metricsNum(limitMatch[1].replace(/,/g, '')) : null;
      return {
        kind: 'context_overflow',
        severity: 'danger',
        title: '上下文超限',
        pillText: '上下文超限',
        detail: `输入超出模型容量上限${serviceLimit ? `（${serviceLimit.toLocaleString('zh-CN')} tokens）` : ''}，请精简上下文或开启新会话`,
        serviceLimit,
        retryAfterSec: null,
        diagnostic,
      };
    }

    const explicitQuota = /(?:quota\s*(?:exceeded|reached|limit|exhausted)|out\s+of\s+quota|exhausted.*(?:capacity|quota)|resource_exhausted.*(?:quota|capacity|billing)|free\s+tier\s+quota|daily\s+quota|weekly\s+quota)/i.test(raw);
    const quotaZero = Boolean(quota && typeof quota.remainingFraction === 'number' && quota.remainingFraction <= 0.0001);
    if (explicitQuota || quotaZero) {
      const resetText = quota && quota.resetTime ? formatQuotaReset(quota.resetTime) : '';
      const poolLabel = (quota && quota.label) || modelName || '当前模型';
      return {
        kind: 'quota_exhausted',
        severity: 'danger',
        title: '额度耗尽',
        pillText: '额度耗尽',
        detail: `${poolLabel} 配额已用尽${resetText ? `，预计 ${resetText} 重置` : ''}，可切换其他可用模型`,
        serviceLimit: null,
        retryAfterSec: null,
        diagnostic,
      };
    }

    if (/(?:rate\s*limit|too\s*many\s*requests|\b429\b|RateLimitError|RESOURCE_EXHAUSTED.*rate)/i.test(raw)) {
      const retryMatch = raw.match(/(?:retry\s+in|retry-after|wait)\s*[:=]?\s*([\d.]+)\s*(?:s|sec|seconds)?/i);
      const retryAfterSec = retryMatch ? parseFloat(retryMatch[1]) : null;
      const sec = retryAfterSec && Number.isFinite(retryAfterSec) ? retryAfterSec : null;
      return {
        kind: 'rate_limited',
        severity: 'warn',
        title: '请求限流',
        pillText: sec ? `限流 ${Math.ceil(sec)}s` : '请求限流',
        detail: `触发服务端频率限制（429）${sec ? `，建议等待 ${sec} 秒后重试` : '，请稍后重试'}`,
        serviceLimit: null,
        retryAfterSec: sec,
        diagnostic,
      };
    }

    if (/(?:context canceled by user|user cancelled|request was aborted|AbortError)/i.test(raw)) {
      return {
        kind: 'canceled',
        severity: 'warn',
        title: '已取消',
        pillText: '已取消',
        detail: '本次请求已由用户或系统取消',
        serviceLimit: null,
        retryAfterSec: null,
        diagnostic,
      };
    }

    if (/(?:UNAUTHENTICATED|PERMISSION_DENIED|\b401\b|\b403\b|invalid api key|credentials expired|permission denied)/i.test(raw)) {
      return {
        kind: 'auth_error',
        severity: 'danger',
        title: '认证异常',
        pillText: '认证异常',
        detail: '身份认证失败或缺少访问权限，请检查账号登录或订阅状态',
        serviceLimit: null,
        retryAfterSec: null,
        diagnostic,
      };
    }

    if (/(?:UNAVAILABLE|\b503\b|\b502\b|\b504\b|server overloaded|high demand|Bad Gateway|Service Unavailable)/i.test(raw)) {
      return {
        kind: 'service_unavailable',
        severity: 'warn',
        title: '服务受限',
        pillText: '服务异常',
        detail: '模型服务暂时过载或不可用，请稍后重试',
        serviceLimit: null,
        retryAfterSec: null,
        diagnostic,
      };
    }

    if (/(?:\bEOF\b|idle timeout|deadline exceeded|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket hang up|fetch failed|Failed to fetch|NetworkError)/i.test(raw)) {
      let reason = '连接失败或超时';
      if (/deadline exceeded|timeout/i.test(raw)) reason = '连接或读取超时';
      else if (/ECONNRESET|socket hang up/i.test(raw)) reason = '连接被对端重置';
      else if (/ECONNREFUSED/i.test(raw)) reason = '连接被拒绝';
      else if (/ENOTFOUND/i.test(raw)) reason = 'DNS 域名解析失败';
      else if (/\bEOF\b/i.test(raw)) reason = '服务端过早关闭连接 (EOF)';
      return {
        kind: 'network_error',
        severity: 'warn',
        title: '网络故障',
        pillText: '网络故障',
        detail: `网络连接异常（${reason}），请检查网络或代理设置`,
        serviceLimit: null,
        retryAfterSec: null,
        diagnostic,
      };
    }

    return {
      kind: 'unknown',
      severity: 'warn',
      title: '调用失败',
      pillText: '调用失败',
      detail: `本次请求未成功：${diagnostic}`,
      serviceLimit: null,
      retryAfterSec: null,
      diagnostic,
    };
  }

  function summarizeRpcRow(row, idx) {
    const m = row && row.chatModel;
    if (!m || typeof m !== 'object') return null;
    const retries = Array.isArray(m.retryInfos) ? m.retryInfos : [];
    const lastRetry = retries.length ? retries[retries.length - 1] : null;
    const errorText = String((lastRetry && lastRetry.error) || m.error || '').trim();
    const model = String(m.modelDisplayName || m.responseModel || m.model || '').trim() || null;
    const cw = m.chatStartMetadata && m.chatStartMetadata.contextWindowMetadata;
    const budget = metricsNum(cw && cw.maxContextTokens);
    const estimate = metricsNum(cw && cw.estimatedTokensUsed);
    const usage = (lastRetry && lastRetry.usage) || m.usage || {};
    const inTok = metricsNum(usage.inputTokens) || 0;
    const outTok = metricsNum(usage.outputTokens) || 0;
    const cacheRead = metricsNum(usage.cacheReadTokens) || 0;
    const thinkTok = metricsNum(usage.thinkingOutputTokens) || 0;
    const respTok = metricsNum(usage.responseOutputTokens) || 0;
    const ttft = metricsSeconds(m.timeToFirstToken);
    const stream = metricsSeconds(m.streamingDuration);
    const ctx = inTok + cacheRead;
    const e2e = ttft + stream;
    const e2eTps = e2e > 0 ? outTok / e2e : 0;
    const streamTps = stream >= 0.25 ? outTok / stream : 0;
    const tps = streamTps > 0 && streamTps <= 600 ? streamTps : e2eTps;
    const indices = Array.isArray(row.stepIndices) ? row.stepIndices.filter(Number.isFinite) : [];
    const startIdx = m.chatStartMetadata && Number.isFinite(m.chatStartMetadata.startStepIndex)
      ? m.chatStartMetadata.startStepIndex : -1;
    const lastStepIndex = Math.max(-1, startIdx, ...indices);
    const call = (ctx > 0 || outTok > 0) && !errorText
      ? { idx, inTok, outTok, cacheRead, thinkTok, respTok, ttft, stream, ctx, tps, e2eTps, model }
      : null;
    return { idx, model, budget, estimate, errorText, lastStepIndex, call };
  }

  function extractTrailingStepError(steps, baseOffset, minStepExclusive) {
    if (!Array.isArray(steps) || !steps.length) return null;
    let latestError = null;
    let lastActivity = -1;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step || typeof step !== 'object') continue;
      const stepIdx = baseOffset + i;
      if (step.userInput || step.plannerResponse) {
        lastActivity = stepIdx;
      } else if (step.errorMessage && step.errorMessage.error) {
        const err = step.errorMessage.error;
        const text = String(err.modelErrorMessage || err.shortError || err.fullError || '').trim();
        if (text) latestError = { index: stepIdx, text };
      }
    }
    if (!latestError || latestError.index <= lastActivity || latestError.index <= minStepExclusive) {
      return null;
    }
    return latestError;
  }

  function initMetrics() {
    const style = document.createElement('style');
    style.id = 'agzh-metrics-style';
    style.textContent = metricsCss;
    (document.head || document.documentElement || document.body).appendChild(style);
    let currentId = '', revision = 0, payload = null, renderedPayload = null, pending = false, stopped = false;
    let pollTimer, mountTimer, row = null, pill = null, tooltip = null, signature = '';
    let open = false;
    let ipc, webFrame, ipcError;
    let cachedCsrf = '';
    let modelConfigs = [], modelConfigsAt = 0;
    const controllers = new Set();
    let session = createSessionState();

    try {
      const electron = require('electron');
      ipc = electron.ipcRenderer;
      webFrame = electron.webFrame;
      if (!ipc || typeof ipc.invoke !== 'function') throw new Error('IPC 不可用');
    } catch {
      ipcError = '当前运行环境不支持指标通信，请使用 --metrics 重新安装并重启应用。';
    }

    function createSessionState() {
      return {
        rpcOffset: 0,
        rpcCalls: new Map(),
        remoteLastStep: -1,
        stepError: null,
        lastValid: null,
      };
    }

    function abortRequests() {
      for (const controller of controllers) {
        try { controller.abort(); } catch {}
      }
      controllers.clear();
    }

    function canUseRpc() {
      return typeof fetch === 'function' && /^https?:$/i.test(String((window.location && window.location.protocol) || ''));
    }

    async function readCsrfToken() {
      if (cachedCsrf) return cachedCsrf;
      try {
        const cfg = window.__APP_CONFIG__;
        if (cfg && typeof cfg.csrfToken === 'string' && cfg.csrfToken) {
          cachedCsrf = cfg.csrfToken;
          return cachedCsrf;
        }
      } catch {}
      if (webFrame && typeof webFrame.executeJavaScript === 'function') {
        try {
          const token = await webFrame.executeJavaScript('window.__APP_CONFIG__ && window.__APP_CONFIG__.csrfToken || ""');
          if (typeof token === 'string' && token) {
            cachedCsrf = token;
            return cachedCsrf;
          }
        } catch {}
      }
      return '';
    }

    async function rpcPost(method, body) {
      const csrf = await readCsrfToken();
      if (!csrf) return null;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) controllers.add(controller);
      const timer = controller ? setTimeout(() => controller.abort(), 4000) : null;
      try {
        const init = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-codeium-csrf-token': csrf,
          },
          body: JSON.stringify(body),
        };
        if (controller) init.signal = controller.signal;
        const response = await fetch(`/exa.language_server_pb.LanguageServerService/${method}`, init);
        if (response.status === 401 || response.status === 403) {
          cachedCsrf = '';
          return null;
        }
        if (!response.ok) return null;
        return await response.json();
      } catch {
        return null;
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (controller) controllers.delete(controller);
      }
    }

    async function refreshModelConfigs(force = false) {
      const now = Date.now();
      if (!force && modelConfigs.length && now - modelConfigsAt < 30000) return modelConfigs;
      if (!force && modelConfigsAt && now - modelConfigsAt < 5000) return modelConfigs;
      modelConfigsAt = now;
      const res = await rpcPost('GetUserStatus', {});
      const configs = res && res.userStatus && res.userStatus.cascadeModelConfigData && res.userStatus.cascadeModelConfigData.clientModelConfigs;
      if (Array.isArray(configs) && configs.length) modelConfigs = configs;
      return modelConfigs;
    }

    async function fetchRpcMetrics(id, requestRevision, state, sqlPromise) {
      if (!canUseRpc()) return null;
      const offset = Math.max(0, state.rpcOffset - 3);
      const [metaRes, sqlResult] = await Promise.all([
        rpcPost('GetCascadeTrajectoryGeneratorMetadata', {
          cascadeId: id,
          generatorMetadataOffset: offset,
          includeMessages: false,
        }),
        sqlPromise,
        refreshModelConfigs(false),
      ]);
      if (stopped || document.hidden || requestRevision !== revision) return null;

      let latest = null;
      let latestValid = null;
      if (metaRes && Array.isArray(metaRes.generatorMetadata)) {
        const rows = metaRes.generatorMetadata;
        state.rpcOffset = rows.length ? offset + rows.length : state.rpcOffset;
        for (let i = 0; i < rows.length; i++) {
          const item = summarizeRpcRow(rows[i], offset + i);
          if (!item) continue;
          latest = item;
          if (item.call) {
            state.rpcCalls.set(item.idx, item.call);
            latestValid = item;
          }
        }
      }

      if (latest && /quota|exhausted/i.test(latest.errorText) && Date.now() - modelConfigsAt > 3000) {
        await refreshModelConfigs(true);
        if (stopped || document.hidden || requestRevision !== revision) return null;
      }

      const localTail = sqlResult && (sqlResult.hasData ? sqlResult.total : sqlResult);
      const localLastStep = localTail && Number.isSafeInteger(localTail.lastStepIdx) ? localTail.lastStepIdx : null;
      const minStep = latest ? latest.lastStepIndex : -1;
      if (state.stepError && state.stepError.index <= minStep) state.stepError = null;
      if ((latest && latest.errorText) || (localLastStep !== null && localLastStep <= minStep)) {
        state.stepError = null;
      } else {
        const tail = localLastStep ?? Math.max(minStep, state.remoteLastStep);
        const stepOffset = Math.max(0, tail - 3);
        const stepsRes = await rpcPost('GetCascadeTrajectorySteps', {
          cascadeId: id,
          stepOffset,
          trajectoryVerbosity: 3,
        });
        if (stopped || document.hidden || requestRevision !== revision) return null;
        if (stepsRes && Array.isArray(stepsRes.steps)) {
          state.remoteLastStep = stepsRes.steps.length ? stepOffset + stepsRes.steps.length - 1 : minStep;
          state.stepError = extractTrailingStepError(stepsRes.steps, stepOffset, minStep);
        }
      }

      return { latest, latestValid, stepError: state.stepError };
    }

    function aggregateRpcTotals(callsMap) {
      if (!callsMap.size) return null;
      const total = { inTok: 0, cacheRead: 0, outTok: 0, thinkTok: 0, respTok: 0, calls: 0, userTurns: null };
      for (const call of callsMap.values()) {
        total.calls++;
        total.inTok += call.inTok;
        total.cacheRead += call.cacheRead;
        total.outTok += call.outTok;
        total.thinkTok += call.thinkTok;
        total.respTok += call.respTok;
      }
      return total;
    }

    function mergePayload(id, sql, rpc, state) {
      const rpcValidCall = rpc && rpc.latestValid && rpc.latestValid.call;
      let last = null;
      let total = null;
      let turn = null;

      if (sql && sql.hasData) {
        total = sql.total;
        turn = sql.turn;
        const sqlLast = sql.last;
        const useRpc = rpcValidCall && (
          rpcValidCall.idx > sqlLast.idx ||
          (rpcValidCall.idx === sqlLast.idx && rpcValidCall.outTok >= sqlLast.outTok &&
           (rpcValidCall.ttft + rpcValidCall.stream) >= (sqlLast.ttft + sqlLast.stream))
        );
        last = useRpc ? { ...sqlLast, ...rpcValidCall } : sqlLast;
      } else if (state.rpcCalls.size) {
        total = aggregateRpcTotals(state.rpcCalls);
        const vals = Array.from(state.rpcCalls.values());
        last = vals[vals.length - 1];
      }

      const rpcLatest = rpc && rpc.latest && (!last || rpc.latest.idx >= last.idx) ? rpc.latest : null;
      const rpcValid = rpc && rpc.latestValid;
      const errorText = (rpcLatest && rpcLatest.errorText) || (rpc && rpc.stepError && rpc.stepError.text) || '';
      const lastModel = (last && last.model) || (sql && sql.model) || null;
      const sameModel = (a, b) => a && b && a.trim().toLowerCase() === b.trim().toLowerCase();
      const matchesCall = row => row && (!last || sameModel(row.model, lastModel) ||
        (row.idx === last.idx && (!row.model || !lastModel)));
      const rawModel = (rpcLatest && (errorText || matchesCall(rpcLatest)) && rpcLatest.model) ||
        (matchesCall(rpcValid) && rpcValid.model) || lastModel ||
        (state.lastValid && state.lastValid.model) || null;
      const rawBudget = (matchesCall(rpcLatest) ? rpcLatest.budget : null) ??
        (matchesCall(rpcValid) ? rpcValid.budget : null);
      const quota = matchModelQuota(rawModel, modelConfigs);
      const model = (rawModel && /^MODEL_/i.test(rawModel) && quota && quota.label) ? quota.label : rawModel;
      const errorState = errorText ? classifyRequestError(errorText, model, quota) : null;
      const contextExceeded = Boolean(errorState && errorState.kind === 'context_overflow');
      const estimate = (rpcLatest && rpcLatest.estimate) ?? null;

      let effectiveLast = last;
      let contextLimit = rawBudget;
      let effectiveTotal = total;
      let effectiveTurn = turn;
      let contextPreserved = false;
      const saved = state.lastValid;
      const contextModel = lastModel || rawModel;
      const sameContext = saved && (!last || sameModel(saved.contextModel, contextModel) ||
        (saved.last.idx === last.idx && (!saved.contextModel || !contextModel)));
      const savedLimit = sameContext ? saved.contextLimit : null;

      if (errorState) {
        if (contextExceeded) {
          contextLimit = errorState.serviceLimit ?? (rpcLatest && rpcLatest.budget) ?? rawBudget ?? savedLimit;
        } else {
          contextLimit = rawBudget ?? savedLimit;
          contextPreserved = Boolean(contextLimit !== null && sameContext);
        }
        if (saved) {
          effectiveLast = last || saved.last;
          effectiveTotal = total || saved.total;
          effectiveTurn = turn || saved.turn;
        }
      } else if (last) {
        const finalLimit = rawBudget ?? savedLimit;
        contextLimit = finalLimit;
        state.lastValid = {
          last,
          total,
          turn,
          contextLimit: finalLimit,
          contextModel,
          model,
        };
      }

      if (!effectiveLast && !errorState && estimate === null) return null;

      return {
        cascadeId: id,
        hasData: Boolean(effectiveLast),
        model,
        contextLimit,
        estimate,
        quota,
        errorState,
        contextExceeded,
        contextPreserved,
        last: effectiveLast,
        total: effectiveTotal,
        turn: effectiveTurn,
      };
    }

    function element(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }
    function number(value, digits = 0) {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? value.toLocaleString('zh-CN', { maximumFractionDigits: digits }) : '—';
    }
    function seconds(value) { return number(value, 2) + ' 秒'; }
    function tokens(value) { return value >= 1000 ? number(value / 1000, 1) + 'k' : number(value); }
    function percentText(ctx, limit) {
      if (!(typeof ctx === 'number' && typeof limit === 'number' && limit > 0)) return '';
      const pct = Math.min(100, Math.max(0, ctx / limit * 100));
      return pct > 0 && pct < 1 ? '<1%' : Math.round(pct) + '%';
    }
    function hideTooltip() {
      open = false;
      if (pill) pill.setAttribute('aria-expanded', 'false');
      if (tooltip) { tooltip.removeAttribute('data-visible'); tooltip.setAttribute('aria-hidden', 'true'); }
    }
    function positionTooltip() {
      if (!tooltip || !pill || pill.style.display === 'none' || !open) return;
      pill.setAttribute('aria-expanded', 'true');
      tooltip.setAttribute('data-visible', '1');
      tooltip.setAttribute('aria-hidden', 'false');
      const rect = pill.getBoundingClientRect();
      const width = tooltip.offsetWidth, height = tooltip.offsetHeight;
      tooltip.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + 'px';
      tooltip.style.top = Math.max(8, rect.top >= height + 8 ? rect.top - height - 8
        : Math.min(rect.bottom + 8, window.innerHeight - height - 8)) + 'px';
    }
    function toggleTooltip() {
      if (open) hideTooltip();
      else { open = true; positionTooltip(); }
    }
    function clear() {
      abortRequests();
      session = createSessionState();
      payload = null; renderedPayload = null; signature = '';
      if (pill) { pill.style.display = 'none'; pill.removeAttribute('data-state'); }
      hideTooltip();
    }
    function footer(box) {
      const direct = box.querySelector('.agy-composer-footer');
      if (direct && direct.children.length >= 2) return direct;
      const rows = box.querySelectorAll('div.flex.w-full.items-center.justify-between');
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].getAttribute('data-testid') !== 'input-box-bottom-toolbar' &&
            rows[i].querySelector('[data-testid="model-selector-trigger"], [data-testid="send-button"]')) return rows[i];
      }
      return null;
    }
    function layout() {
      if (!row || !row.isConnected || !pill || !payload) return;
      const left = row.children[0];
      if (!left) return;
      if (row.getAttribute('data-ag-row-mode') !== 'middle') row.setAttribute('data-ag-row-mode', 'middle');
      if (pill.parentElement !== left) left.appendChild(pill);
      positionTooltip();
    }
    const resizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(scheduleMount) : null;
    function mount() {
      clearTimeout(mountTimer);
      mountTimer = undefined;
      if (stopped || document.hidden || !currentId || !payload) return;
      const box = document.getElementById('antigravity.agentSidePanelInputBox') || document.querySelector('.surface-composer.bg-card-border');
      const nextRow = box && footer(box);
      if (!nextRow || nextRow.children.length < 2) {
        if (row) { row.removeAttribute('data-ag-row-mode'); row = null; }
        if (resizeObserver) resizeObserver.disconnect();
        if (pill) pill.style.display = 'none';
        hideTooltip();
        return;
      }
      if (!pill) {
        pill = element('button'); pill.id = 'ag-live-metrics-pill'; pill.type = 'button';
        pill.setAttribute('aria-label', '切换实时指标详情');
        pill.setAttribute('aria-expanded', 'false');
        pill.setAttribute('aria-controls', 'ag-live-metrics-tooltip');
        pill.setAttribute('translate', 'no');
        const text = element('span'); text.id = 'ag-live-metrics-text'; pill.appendChild(text);
        tooltip = element('div'); tooltip.id = 'ag-live-metrics-tooltip';
        tooltip.setAttribute('role', 'tooltip'); tooltip.setAttribute('translate', 'no');
        tooltip.setAttribute('aria-hidden', 'true'); document.body.appendChild(tooltip);
        pill.addEventListener('click', toggleTooltip);
        pill.addEventListener('keydown', event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleTooltip(); }
        });
      }
      if (!tooltip.isConnected) document.body.appendChild(tooltip);
      if (row !== nextRow) {
        if (row) row.removeAttribute('data-ag-row-mode');
        if (resizeObserver) resizeObserver.disconnect();
        row = nextRow;
        if (resizeObserver) { resizeObserver.observe(row); resizeObserver.observe(row.children[0]); resizeObserver.observe(row.children[1]); }
      }
      render();
      layout();
    }
    function scheduleMount() {
      if (!mountTimer && !stopped && !document.hidden) mountTimer = setTimeout(mount, 80);
    }
    function detailRow(parent, label, value) {
      const line = element('div', 'ag-tt-row');
      line.appendChild(element('span', 'ag-tt-lbl', label));
      line.appendChild(element('span', 'ag-tt-val', value)); parent.appendChild(line);
    }
    function setPillParts(container, parts) {
      parts.forEach((value, index) => {
        if (index) container.appendChild(element('span', 'ag-sep', '·'));
        container.appendChild(element('span', '', value));
      });
    }
    function render() {
      if (!pill || !payload) return;
      if (payload !== renderedPayload) {
        renderedPayload = payload;
        const nextSignature = JSON.stringify(payload);
        if (signature !== nextSignature) {
          signature = nextSignature;
          const text = pill.firstElementChild;
          text.replaceChildren(); tooltip.replaceChildren();
          if (payload.error) {
            pill.setAttribute('data-state', 'danger');
            text.textContent = '指标暂不可用';
            tooltip.appendChild(element('div', 'ag-tt-hdr', '指标读取失败'));
            tooltip.appendChild(element('div', '', payload.error));
          } else {
            const last = payload.last, total = payload.total, turn = payload.turn;
            const limit = payload.contextLimit, err = payload.errorState, quota = payload.quota;
            const pct = !payload.contextExceeded && last && typeof limit === 'number' && limit > 0
              ? Math.min(100, Math.max(0, last.ctx / limit * 100)) : null;

            const pillState = err ? err.severity : (pct !== null && pct >= 90 ? 'danger' : pct !== null && pct >= 75 ? 'warn' : '');
            if (pillState) pill.setAttribute('data-state', pillState);
            else pill.removeAttribute('data-state');

            if (err) {
              const parts = [err.pillText];
              if (!payload.contextExceeded && pct !== null) parts.push(percentText(last.ctx, limit));
              else if (!payload.contextExceeded && last && last.tps > 0) parts.push(number(last.tps, 1) + ' tok/s');
              setPillParts(text, parts);
            } else if (last) {
              const parts = [number(last.tps, 1) + ' tok/s', '首字 ' + seconds(last.ttft), '输出 ' + tokens(last.outTok)];
              if (pct !== null) parts.push(percentText(last.ctx, limit));
              setPillParts(text, parts);
            } else {
              const parts = ['预估上下文 ' + tokens(payload.estimate)];
              if (typeof limit === 'number' && limit > 0) parts.push('上限 ' + tokens(limit));
              setPillParts(text, parts);
            }

            if (payload.localError) {
              tooltip.appendChild(element('div', 'ag-tt-note', payload.localError));
            }

            if (err) {
              const alert = element('div', 'ag-tt-alert');
              alert.setAttribute('data-tone', err.severity);
              alert.appendChild(element('div', 'ag-tt-alert-title', '异常诊断 · ' + err.title));
              alert.appendChild(element('div', '', err.detail));
              if (err.diagnostic) alert.appendChild(element('div', 'ag-tt-diag', err.diagnostic));
              if (payload.contextPreserved) {
                alert.appendChild(element('div', 'ag-tt-note', '已保留最近一次有效上下文读数（未因本次异常清零）。'));
              }
              tooltip.appendChild(alert);
            }

            let hasSection = false;
            const quotaLine = (() => {
              if (!quota || typeof quota.remainingFraction !== 'number') return '';
              const remainPct = Math.max(0, Math.min(100, quota.remainingFraction * 100));
              const resetText = quota.resetTime ? ` · ${formatQuotaReset(quota.resetTime)} 重置` : '';
              return remainPct <= 0.01 ? `已耗尽${resetText}` : `剩余 ${number(remainPct, 1)}%${resetText}`;
            })();

            if (last) {
              hasSection = true;
              tooltip.appendChild(element('div', 'ag-tt-hdr', '最新调用 · #' + number(last.idx + 1)));
              detailRow(tooltip, '生成速度 / 端到端', number(last.tps, 1) + ' / ' + number(last.e2eTps, 1) + ' tok/s');
              detailRow(tooltip, '首字延迟 / 流式时长', seconds(last.ttft) + ' / ' + seconds(last.stream));
              detailRow(tooltip, '输入 / 缓存读取', number(last.inTok) + ' / ' + number(last.cacheRead));
              detailRow(tooltip, '输出 / 思考 / 正文', [last.outTok, last.thinkTok, last.respTok].map(value => number(value)).join(' / '));

              if (payload.contextExceeded) {
                const limitStr = typeof limit === 'number' && limit > 0 ? number(limit) : '未知';
                const estStr = typeof payload.estimate === 'number' ? '≈ ' + number(payload.estimate) : '已超限';
                detailRow(tooltip, '上下文 / 模型上限', estStr + ' / ' + limitStr);
              } else if (typeof limit === 'number' && limit > 0) {
                detailRow(tooltip, '上下文 / 模型上限', `${number(last.ctx)} / ${number(limit)} (${number(pct, 1)}%)`);
              } else {
                detailRow(tooltip, '上下文 / 模型上限', number(last.ctx) + ' / 未知');
              }
            } else if (typeof payload.estimate === 'number') {
              hasSection = true;
              tooltip.appendChild(element('div', 'ag-tt-hdr', '当前请求估算'));
              const limitStr = typeof limit === 'number' && limit > 0 ? number(limit) : '未知';
              detailRow(tooltip, '预估上下文 / 模型上限', '≈ ' + number(payload.estimate) + ' / ' + limitStr);
              if (quotaLine) detailRow(tooltip, '模型配额', quotaLine);
            }

            if (turn) {
              tooltip.appendChild(element('div', 'ag-tt-hdr' + (hasSection ? ' ag-tt-sec' : ''), '本轮统计'));
              hasSection = true;
              detailRow(tooltip, '调用数 / 时长', number(turn.steps) + ' / ' + seconds(turn.duration));
              detailRow(tooltip, '输出 / 思考 / 正文', [turn.outTok, turn.thinkTok, turn.respTok].map(value => number(value)).join(' / '));
            }
            if (total) {
              tooltip.appendChild(element('div', 'ag-tt-hdr' + (hasSection ? ' ag-tt-sec' : ''), '会话累计'));
              hasSection = true;
              const userTurnsStr = typeof total.userTurns === 'number' ? number(total.userTurns) : '—';
              detailRow(tooltip, '调用 / 用户提问', number(total.calls) + ' / ' + userTurnsStr);
              const input = total.inTok + total.cacheRead;
              const cacheRate = input > 0 ? ` (${number(total.cacheRead / input * 100, 1)}%)` : '';
              detailRow(tooltip, '输入 / 缓存读取', `${number(total.inTok)} / ${number(total.cacheRead)}${cacheRate}`);
              detailRow(tooltip, '输出 / 思考 / 正文', [total.outTok, total.thinkTok, total.respTok].map(value => number(value)).join(' / '));
              if (quotaLine) detailRow(tooltip, '模型配额', quotaLine);
            } else if (quotaLine && !last && typeof payload.estimate !== 'number' && !(err && err.kind === 'quota_exhausted')) {
              detailRow(tooltip, '模型配额', quotaLine);
            }
          }
        }
      }
      pill.style.display = 'inline-flex';
    }
    function armPoll() {
      clearTimeout(pollTimer);
      if (!stopped && !document.hidden) pollTimer = setTimeout(tick, 2500);
    }
    function refresh() {
      if (pending || stopped || document.hidden || !currentId) return;
      if (ipcError && !canUseRpc()) { payload = { cascadeId: currentId, error: ipcError }; mount(); return; }
      const id = currentId, requestRevision = revision, activeSession = session;
      pending = true;
      const sqlPromise = Promise.resolve().then(async () => {
        if (ipcError) return { error: ipcError };
        try {
          const result = await ipc.invoke('agzh:metrics', id);
          if (!result || typeof result.cascadeId !== 'string' || result.cascadeId.toLowerCase() !== id) {
            throw new Error('指标响应与当前会话不一致');
          }
          return result.error ? { error: '本地会话指标读取失败：' + result.error } : result;
        } catch (error) {
          return { error: '指标通信失败，请使用 --metrics 重新安装并重启应用。详情：' + error.message };
        }
      });
      const rpcPromise = fetchRpcMetrics(id, requestRevision, activeSession, sqlPromise).catch(() => null);

      Promise.all([sqlPromise, rpcPromise]).then(([result, rpcResult]) => {
        if (stopped || document.hidden || requestRevision !== revision || metricsCascadeId(window.location) !== id) return;
        const merged = mergePayload(id, result, rpcResult, activeSession);
        if (merged || result.error) {
          payload = merged ? { ...merged, localError: result.error } : { cascadeId: id, error: result.error };
          mount();
        } else {
          payload = null; renderedPayload = null; signature = '';
          if (pill) { pill.style.display = 'none'; pill.removeAttribute('data-state'); }
          hideTooltip();
        }
      }).catch(error => {
        if (stopped || document.hidden || requestRevision !== revision || metricsCascadeId(window.location) !== id) return;
        payload = { cascadeId: id, error: '指标通信失败，请使用 --metrics 重新安装并重启应用。详情：' + error.message };
        mount();
      }).finally(() => {
        pending = false;
        if (requestRevision !== revision) refresh();
      });
    }
    function checkRoute() {
      const id = metricsCascadeId(window.location);
      if (id === currentId) return false;
      currentId = id; revision++; clear();
      if (!document.hidden) refresh();
      return true;
    }
    function tick() {
      if (stopped || document.hidden) return;
      if (!checkRoute()) refresh();
      scheduleMount(); armPoll();
    }
    function onVisibility() {
      clearTimeout(pollTimer); clearTimeout(mountTimer); mountTimer = undefined;
      if (document.hidden) { revision++; abortRequests(); hideTooltip(); }
      else tick();
    }
    function onRoute() { checkRoute(); scheduleMount(); }
    function onScroll(event) { if (!tooltip || !tooltip.contains(event.target)) hideTooltip(); }
    function onKey(event) { if (event.key === 'Escape') hideTooltip(); }
    function onPointerDown(event) {
      if (!open || !pill || !tooltip) return;
      if (!pill.contains(event.target) && !tooltip.contains(event.target)) hideTooltip();
    }
    function isOwnMutation(mutation) {
      if (mutation.target && mutation.target.closest &&
          mutation.target.closest('#ag-live-metrics-pill, #ag-live-metrics-tooltip')) return true;
      const added = mutation.addedNodes;
      const removed = mutation.removedNodes;
      const addedLen = added ? added.length : 0;
      const removedLen = removed ? removed.length : 0;
      if (addedLen + removedLen === 0) return false;
      for (let i = 0; i < addedLen; i++) {
        if (added[i] !== pill && added[i] !== tooltip) return false;
      }
      for (let i = 0; i < removedLen; i++) {
        if (removed[i] !== pill && removed[i] !== tooltip) return false;
      }
      return true;
    }
    const observer = new MutationObserver(mutations => {
      if (stopped || document.hidden) return;
      checkRoute();
      if (mutations.some(mutation => !isOwnMutation(mutation))) scheduleMount();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.addEventListener('popstate', onRoute);
    window.addEventListener('hashchange', onRoute);
    window.addEventListener('resize', scheduleMount);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKey);
    if (window.navigation) window.navigation.addEventListener('currententrychange', onRoute);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('unload', () => {
      stopped = true; revision++; abortRequests(); clearTimeout(pollTimer); clearTimeout(mountTimer);
      observer.disconnect(); if (resizeObserver) resizeObserver.disconnect();
      window.removeEventListener('popstate', onRoute);
      window.removeEventListener('hashchange', onRoute);
      window.removeEventListener('resize', scheduleMount);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKey);
      if (window.navigation) window.navigation.removeEventListener('currententrychange', onRoute);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('pointerdown', onPointerDown, true);
      if (pill) pill.remove(); if (tooltip) tooltip.remove();
      style.remove();
      if (row) row.removeAttribute('data-ag-row-mode');
    }, { once: true });
    tick();
  }
