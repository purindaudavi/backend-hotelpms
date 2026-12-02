const { expireWebsitePaymentHolds } = require("./ibe-payment.service");

function startIbePaymentJob({ intervalMs = 60000 } = {}) {
  let stopped = false, running = null;
  function tick() {
    if (stopped || running) return;
    running = expireWebsitePaymentHolds().catch((error) => {
      console.error("Online payment expiry scan failed", error.name);
    }).finally(() => { running = null; });
  }
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick(); // Catch up persisted deadlines after downtime.
  return async () => { stopped = true; clearInterval(timer); await running; };
}

module.exports = { startIbePaymentJob };
