// Serialize connection transitions and pin the client while work is in flight.
function createDatabaseIdleGate({ connect, disconnect, idleMs, onError = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout }) {
  let active = 0;
  let generation = 0;
  let connected = false;
  let timer = null;
  let transition = Promise.resolve();

  function serialize(operation) {
    const result = transition.then(operation);
    transition = result.catch(() => {});
    return result;
  }

  function schedule() {
    if (!idleMs || active || !connected || timer !== null) return;
    const expected = generation;
    timer = setTimer(() => {
      timer = null;
      void serialize(async () => {
        if (active || generation !== expected || !connected) return;
        await disconnect();
        connected = false;
      }).catch(onError).finally(schedule);
    }, idleMs);
    timer?.unref?.();
  }

  function hold() {
    active++;
    generation++;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      schedule();
    };
  }

  async function run(operation) {
    const release = hold();
    try {
      await serialize(async () => {
        if (!connected) {
          await connect();
          connected = true;
        }
      });
      return await operation();
    } finally {
      release();
    }
  }

  return { hold, run };
}

module.exports = { createDatabaseIdleGate };
