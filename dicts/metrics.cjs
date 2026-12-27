'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Worker, parentPort, workerData } = require('node:worker_threads');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const cache = new Map();
const MAX_CACHE = 30;

function proto(buffer, stepIndices) {
  let offset = 0;
  const fields = new Map();
  function varint(limit = buffer.length) {
    let value = 0n;
    for (let byte = 0; byte < 10; byte++) {
      if (offset >= limit) throw new Error('截断的指标数据');
      const part = buffer[offset++];
      if (byte === 9 && part > 1) throw new Error('无效的指标整数');
      value |= BigInt(part & 127) << BigInt(byte * 7);
      if (!(part & 128)) return value;
    }
    throw new Error('无效的指标整数');
  }
  while (offset < buffer.length) {
    const tag = varint();
    if (tag < 8n || tag > 0xffffffffn) throw new Error('无效的指标字段');
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      const value = varint();
      if (stepIndices && field === 2) stepIndices.push(value);
      else fields.set(field, value);
    } else if (wire === 1 || wire === 2 || wire === 5) {
      const size = wire === 2 ? varint() : BigInt(wire === 1 ? 8 : 4);
      if (size > BigInt(buffer.length - offset)) throw new Error('截断的指标字段');
      const end = offset + Number(size);
      if (stepIndices && field === 2 && wire === 2) {
        while (offset < end) stepIndices.push(varint(end));
      } else {
        fields.set(field, buffer.subarray(offset, end));
      }
      offset = end;
    } else {
      throw new Error('不支持的指标字段');
    }
  }
  return fields;
}

function message(fields, field) {
  const value = fields.get(field);
  if (value === undefined) return new Map();
  if (!(value instanceof Uint8Array)) throw new Error('无效的指标消息');
  return proto(value);
}

function number(fields, field) {
  const value = fields.get(field);
  if (value === undefined) return 0;
  if (typeof value !== 'bigint' || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('无效的指标数值');
  }
  return Number(value);
}

function duration(fields, field) {
  const value = message(fields, field);
  const nanos = number(value, 2);
  if (nanos >= 1e9) throw new Error('无效的指标耗时');
  return number(value, 1) + nanos / 1e9;
}

function utf8(fields, field) {
  const value = fields.get(field);
  if (!(value instanceof Uint8Array)) return null;
  const text = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    .toString('utf8')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  return text ? text.slice(0, 200) : null;
}

function signature(dbPath) {
  function stat(file, optional) {
    try {
      const value = fs.lstatSync(file, { bigint: true });
      if (!value.isFile()) throw new Error('指标文件不是普通文件');
      return `${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
    } catch (error) {
      if (optional && error.code === 'ENOENT') return null;
      throw error;
    }
  }
  const db = stat(dbPath, true);
  return db === null ? null : `${db}|${stat(`${dbPath}-wal`, true)}`;
}

function readMetrics(cascadeId, conversationsDir) {
  if (typeof cascadeId !== 'string' || !UUID.test(cascadeId)) {
    throw new Error('无效的会话标识');
  }
  const dbPath = path.join(conversationsDir, `${cascadeId.toLowerCase()}.db`);
  const before = signature(dbPath);
  const empty = { cascadeId, hasData: false };
  if (before === null) {
    cache.delete(dbPath);
    return empty;
  }
  const cached = cache.get(dbPath);
  if (cached && cached.signature === before) {
    cache.delete(dbPath);
    cache.set(dbPath, cached);
    return { ...cached.payload, cascadeId };
  }

  let db;
  let rows;
  let user;
  let lastStepIdx;
  try {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true });
    // All queries must describe the same live WAL snapshot.
    db.exec('BEGIN');
    rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
    user = db.prepare('SELECT COUNT(*) AS count, COALESCE(MAX(idx), -1) AS lastIdx FROM steps WHERE step_type = ?').get(14);
    lastStepIdx = db.prepare('SELECT MAX(idx) AS maxIdx FROM steps').get().maxIdx;
    db.exec('COMMIT');
  } finally {
    if (db) db.close();
  }

  let last = null;
  const turn = { steps: 0, outTok: 0, thinkTok: 0, respTok: 0, duration: 0 };
  const total = {
    inTok: 0, cacheRead: 0, outTok: 0, thinkTok: 0, respTok: 0,
    calls: 0, userTurns: user.count, lastStepIdx: lastStepIdx ?? -1,
  };
  for (const row of rows) {
    try {
      if (!Number.isSafeInteger(row.idx) || row.idx < 0 || !(row.data instanceof Uint8Array)) continue;
      const stepIndices = [];
      const chat = message(proto(row.data, stepIndices), 1);
      const usage = message(chat, 4);
      const inTok = number(usage, 2);
      const outTok = number(usage, 3);
      const cacheRead = number(usage, 5);
      const thinkTok = number(usage, 9);
      const respTok = number(usage, 10);
      const ttft = duration(chat, 11);
      const stream = duration(chat, 12);
      const model = utf8(chat, 21) || utf8(chat, 19);
      const ctx = inTok + cacheRead;
      if (!Number.isSafeInteger(ctx)) throw new Error('无效的上下文数值');
      if (ctx === 0 && outTok === 0) continue;
      // CortexStepGeneratorMetadata.step_indices, or ChatStartMetadata.start_step_index
      // while the generated step has yet to be attached to its call.
      const start = stepIndices.length ? undefined : message(chat, 9).get(1);
      const inTurn = user.lastIdx >= 0 && (stepIndices.length
        ? stepIndices.some(index => index <= 0xffffffffn && index > BigInt(user.lastIdx))
        : typeof start === 'bigint' && start <= 0xffffffffn && start >= BigInt(user.lastIdx));
      last = { idx: row.idx, inTok, outTok, cacheRead, thinkTok, respTok, ttft, stream, ctx, model };
      total.calls++;
      for (const key of ['inTok', 'cacheRead', 'outTok', 'thinkTok', 'respTok']) total[key] += last[key];
      if (inTurn) {
        turn.steps++;
        turn.outTok += outTok;
        turn.thinkTok += thinkTok;
        turn.respTok += respTok;
        turn.duration += ttft + stream;
      }
    } catch {
      // Incomplete metadata snapshots must not erase an earlier valid call.
    }
  }

  let payload = lastStepIdx === null ? empty : { ...empty, lastStepIdx };
  if (last) {
    const e2e = last.ttft + last.stream;
    last.e2eTps = e2e > 0 ? last.outTok / e2e : 0;
    const streamTps = last.stream >= 0.25 ? last.outTok / last.stream : 0;
    last.tps = streamTps > 0 && streamTps <= 600 ? streamTps : last.e2eTps;
    payload = { cascadeId, hasData: true, model: last.model, last, total, turn };
  }
  // A writer may have committed while the read transaction was in progress.
  if (signature(dbPath) === before) {
    cache.delete(dbPath);
    cache.set(dbPath, { signature: before, payload });
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
  }
  return payload;
}

function createBackgroundReader(conversationsDir) {
  let worker;
  const requests = new Map();

  function startWorker() {
    // Pass the bundled source so the worker only needs Node built-ins, including in an ASAR.
    const thread = new Worker(fs.readFileSync(__filename, 'utf8'), {
      eval: true,
      workerData: { agzhMetricsDirectory: conversationsDir },
    });
    function reset(error) {
      if (worker !== thread) return;
      worker = undefined;
      for (const request of requests.values()) request.reject(error);
      requests.clear();
    }
    thread.on('error', reset);
    thread.on('exit', () => reset(new Error('指标后台线程已退出')));
    thread.on('message', ({ cascadeId, result, errorCode }) => {
      if (worker !== thread) return;
      const request = requests.get(cascadeId);
      if (!request) return;
      requests.delete(cascadeId);
      if (!requests.size) thread.unref();
      if (result) request.resolve(result);
      else request.reject(Object.assign(new Error('无法读取会话指标'), { code: errorCode }));
    });
    return thread;
  }

  return function readInBackground(cascadeId) {
    const pending = requests.get(cascadeId);
    if (pending) return pending.promise;
    worker ??= startWorker();
    const request = {};
    request.promise = new Promise((resolve, reject) => Object.assign(request, { resolve, reject }));
    worker.ref();
    try {
      worker.postMessage(cascadeId);
    } catch (error) {
      if (!requests.size) worker.unref();
      throw error;
    }
    requests.set(cascadeId, request);
    return request.promise;
  };
}

let registered = false;
function register() {
  if (registered) return;
  const { app, ipcMain } = require('electron');
  const { trustedSender } = require('./agzh-runtime.cjs');
  const conversationsDir = path.join(os.homedir(), '.gemini',
    /insiders/i.test(app.getName()) ? 'antigravity-insiders' : 'antigravity', 'conversations');
  const appPath = path.resolve(app.getAppPath());
  const readInBackground = createBackgroundReader(conversationsDir);
  ipcMain.handle('agzh:metrics', async (event, cascadeId) => {
    const empty = { cascadeId: typeof cascadeId === 'string' && UUID.test(cascadeId) ? cascadeId : null, hasData: false };
    if (!trustedSender(event, appPath)) return { ...empty, error: '不受信任的指标请求' };
    if (!empty.cascadeId) return { ...empty, error: '无法读取会话指标' };
    try {
      return await readInBackground(cascadeId);
    } catch (error) {
      const message = error.code === 'ERR_UNKNOWN_BUILTIN_MODULE'
        ? '客户端缺少内置 SQLite，请升级 Antigravity 后重试。' : '无法读取会话指标';
      return { ...empty, error: message };
    }
  });
  registered = true;
}

if (parentPort && workerData?.agzhMetricsDirectory) {
  const conversationsDir = workerData.agzhMetricsDirectory;
  parentPort.on('message', cascadeId => {
    try {
      parentPort.postMessage({ cascadeId, result: readMetrics(cascadeId, conversationsDir) });
    } catch (error) {
      parentPort.postMessage({ cascadeId, errorCode: error.code });
    }
  });
}

module.exports = { readMetrics, register };
