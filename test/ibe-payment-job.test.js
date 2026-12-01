const test = require("node:test");
const assert = require("node:assert/strict");

test("the shared expiry job catches up on startup, avoids overlapping scans and stops cleanly", async (t) => {
  let release;
  const firstScan = new Promise(resolve => { release = resolve; });
  const service = require("../services/ibe-payment.service");
  const stub = t.mock.method(service, "expireWebsitePaymentHolds", () => firstScan);
  // Load after stubbing: the production job still uses its real interval/lifecycle.
  const { startIbePaymentJob } = require("../services/ibe-payment-job.service");
  const stop = startIbePaymentJob({ intervalMs: 10 });
  assert.equal(stub.mock.callCount(), 1, "startup scans persisted deadlines immediately");
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(stub.mock.callCount(), 1, "a slow scan must not overlap the next tick");
  let stopped = false;
  const closing = stop().then(() => { stopped = true; });
  await Promise.resolve();
  assert.equal(stopped, false, "shutdown waits for an in-flight transaction");
  release({ checked: 0, expired: 0 });
  await closing;
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(stub.mock.callCount(), 1, "shutdown clears the interval");
});
