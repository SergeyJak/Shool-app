const test = require("node:test");
const assert = require("node:assert/strict");
const { createDatabaseIdleGate } = require("../lib/database-idle");

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(overrides = {}) {
  const timers = new Map();
  let id = 0;
  let opens = 0;
  let closes = 0;
  const errors = [];
  const gate = createDatabaseIdleGate({
    idleMs: 120000,
    connect: async () => { opens++; },
    disconnect: async () => { closes++; },
    setTimer: (fn, delay) => {
      assert.equal(delay, 120000);
      timers.set(++id, fn);
      return id;
    },
    clearTimer: token => timers.delete(token),
    onError: error => errors.push(error),
    ...overrides
  });
  return {
    gate, timers, errors,
    get opens() { return opens; },
    get closes() { return closes; },
    async expire() {
      const current = [...timers.values()];
      timers.clear();
      current.forEach(fn => fn());
      await flush();
    }
  };
}

test("idle database closes and concurrent requests share one new connection", async () => {
  const f = fixture();
  await f.gate.run(async () => {});
  assert.equal(f.opens, 1);
  assert.equal(f.timers.size, 1);
  await f.expire();
  assert.equal(f.closes, 1);
  assert.equal(f.timers.size, 0);
  await Promise.all([f.gate.run(async () => 1), f.gate.run(async () => 2)]);
  assert.equal(f.opens, 2);
  assert.equal(f.timers.size, 1);
});

test("in-flight HTTP or transaction work prevents idle closing", async () => {
  const f = fixture();
  const work = deferred();
  const running = f.gate.run(() => work.promise);
  await flush();
  assert.equal(f.timers.size, 0);
  await f.expire();
  assert.equal(f.closes, 0);
  work.resolve();
  await running;
  await f.expire();
  assert.equal(f.closes, 1);
});

test("socket transport pins the client until the last release", async () => {
  const f = fixture();
  await f.gate.run(async () => {});
  const releaseA = f.gate.hold();
  const releaseB = f.gate.hold();
  releaseA();
  releaseA();
  await f.expire();
  assert.equal(f.closes, 0);
  releaseB();
  await f.expire();
  assert.equal(f.closes, 1);
});

test("request racing a close waits for completion before reconnecting", async () => {
  const closing = deferred();
  const calls = [];
  const f = fixture({
    connect: async () => { calls.push("open"); },
    disconnect: async () => { calls.push("closing"); await closing.promise; calls.push("closed"); }
  });
  await f.gate.run(async () => {});
  await f.expire();
  const next = f.gate.run(async () => { calls.push("request"); });
  await flush();
  assert.deepEqual(calls, ["open", "closing"]);
  closing.resolve();
  await next;
  assert.deepEqual(calls, ["open", "closing", "closed", "open", "request"]);
});

test("failed connection releases the lease and a later request can retry", async () => {
  let attempts = 0;
  const f = fixture({ connect: async () => { if (++attempts === 1) throw Error("offline"); } });
  await assert.rejects(f.gate.run(async () => assert.fail("must not run")), /offline/);
  assert.equal(f.timers.size, 0);
  await f.gate.run(async () => {});
  assert.equal(attempts, 2);
  await f.expire();
  assert.equal(f.closes, 1);
});

test("disable timeout keeps database connected", async () => {
  const f = fixture({ idleMs: 0 });
  await f.gate.run(async () => {});
  await f.expire();
  assert.equal(f.timers.size, 0);
  assert.equal(f.closes, 0);
});

test("a stale timer queued before new activity cannot close a fresh idle window", async () => {
  const f = fixture();
  await f.gate.run(async () => {});
  const expiring = f.expire();
  const release = f.gate.hold();
  release();
  await expiring;
  assert.equal(f.closes, 0);
  assert.equal(f.timers.size, 1);
  await f.expire();
  assert.equal(f.closes, 1);
});
