require("dotenv").config();

for (const name of ["JWT_SECRET", "JWT_SECRET_REFRESH"]) {
  if (!process.env[name]) throw new Error(`${name} must be configured before starting the backend.`);
}

const cors = require("cors");
const express = require("express");
const mongoose = require("mongoose");
const { connectDatabase, disconnectDatabase } = require("./config/database");
const mailRoutes = require("./routes/mail");
const roomRoutes = require("./routes/rooms");
const guestRoutes = require("./routes/guest");
const bookingRoutes = require("./routes/bookings");
const createEventRoutes = require("./routes/create-event");
const reportRoutes = require("./routes/reports");
const rateRoutes = require("./routes/rates");
const invoiceRoutes = require("./routes/invoices");
const creditRoutes = require("./routes/credits");
const refundRoutes = require("./routes/refunds");
const withdrawalRoutes = require("./routes/withdrawals");
const transactionRoutes = require("./routes/transactions");
const purchaseRoutes = require("./routes/purchases");
const expenseRoutes = require("./routes/expenses");
const receivableRoutes = require("./routes/receivables");
const travelAgentRoutes = require("./routes/travelagent");
const housekeepingRoutes = require("./routes/housecleaning");
const propertyRoutes = require("./routes/property");
const propertyCreationRoutes = require("./routes/property-creation");
const platformPropertyRoutes = require("./routes/platform-properties");
const propertyDeletionRoutes = require("./routes/property-deletion");
const otaSimulatorRoutes = require("./routes/ota-simulator");
const testChannelConnectionRoutes = require("./routes/test-channel-connection");
const channelBookingRoutes = require("./routes/channel-bookings");
const channelConnectionRequestRoutes = require("./routes/channel-connection-requests");
const internalChannelRequestRoutes = require("./routes/internal-channel-requests");
const nightAuditRoutes = require("./routes/night-audit-v2");
const emailTemplateRoutes = require("./routes/email-templates");
const authRoutes = require("./routes/auth");
const notificationRoutes = require("./routes/notifications");
const financialTargetRoutes = require("./routes/financial-targets");
const financeRoutes = require("./routes/finance");
const publicIbeRoutes = require("./routes/public-ibe");

const app = express();
const { authenticateWorkspace, requirePropertyAccess, requireDemoReadAccess, isPublicPropertyMedia } = require("./services/property-access.service");
const port = Number(process.env.PORT) || 3500;
const frontendOrigin = process.env.FRONTEND_ORIGIN || "http://localhost:3000";

app.use("/api/public/ibe", cors({ origin: "*", methods: ["GET", "POST"], allowedHeaders: ["Content-Type", "X-IBE-API-Key"] }), publicIbeRoutes);
app.use(cors({ origin: frontendOrigin }));
app.use("/api/money-requests", express.json({ limit: "5mb" }));
app.use(express.json({ limit: "1mb" }));

app.get("/", (_req, res) => {
  res.send("server is running");
});

app.get("/api/health", (_req, res) => {
  const databaseConnected = mongoose.connection.readyState === 1;
  res.status(databaseConnected ? 200 : 503).json({
    status: databaseConnected ? "ok" : "degraded",
    database: databaseConnected ? "connected" : "disconnected"
  });
});
//auth,login,register,forgot password,reset password,logout
app.use("/api/auth", authRoutes);
// Account-scoped approval workflow; never depends on membership of a hotel.
app.use("/api/property-creation", authenticateWorkspace, propertyCreationRoutes);
app.use("/api/platform/properties", authenticateWorkspace, platformPropertyRoutes);
app.use("/api/property-deletion", authenticateWorkspace, propertyDeletionRoutes);
// Internal reviewers are authenticated separately from hotel-scoped API routes.
// Public registration cannot create admin/developer accounts.
app.use("/api/internal/channel-requests", authenticateWorkspace, internalChannelRequestRoutes);
app.use("/api", (req, res, next) => {
  if (isPublicPropertyMedia(req)) return next();
  if (req.get("x-demo-workspace") === "1") return requireDemoReadAccess(req, res, next);
  return authenticateWorkspace(req, res, (error) => {
    if (error) return next(error);
    return requirePropertyAccess(req, res, next);
  });
});
app.use("/api", mailRoutes);
app.use("/api/rooms", roomRoutes);
app.use("/api/guests", guestRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/events", createEventRoutes);
app.use("/api/reports", reportRoutes);
app.use("/api/rates", rateRoutes);
app.use("/api/invoices", invoiceRoutes);
app.use("/api/credits", creditRoutes);
app.use("/api/refunds", refundRoutes);
app.use("/api/withdrawals", withdrawalRoutes);
app.use("/api/money-requests", require("./routes/money-requests"));
app.use("/api/transactions", transactionRoutes);
app.use("/api/purchases", purchaseRoutes);
app.use("/api/expenses", expenseRoutes);
app.use("/api/receivables", receivableRoutes);
app.use("/api/travel-agents", travelAgentRoutes);
app.use("/api/housekeeping", housekeepingRoutes);
app.use("/api/properties", propertyRoutes);
app.use("/api/integrations/ota-simulator", otaSimulatorRoutes);
app.use("/api/integrations/test-channel", testChannelConnectionRoutes);
app.use("/api/channel-bookings", channelBookingRoutes);
app.use("/api/channel-requests", channelConnectionRequestRoutes);
app.use("/api/night-audit", nightAuditRoutes);
app.use("/api/email-templates", emailTemplateRoutes);
app.use("/api/notifications", notificationRoutes);
app.use("/api/financial-targets", financialTargetRoutes);
app.use("/api/finance", financeRoutes);
app.use("/api/activity-logs", require("./routes/activity-logs"));
app.use("/api/search", require("./routes/workspace-search"));

app.use((error, _req, res, _next) => {
  const status = Number(error?.statusCode || error?.status || 500);
  if (status >= 500) console.error(error);
  return res.status(status).json({
    message: error?.message || "The request could not be completed.",
    ...(error?.code && typeof error.code === "string" ? { code: error.code } : {})
  });
});

async function startServer() {
  await connectDatabase();
  // Build the idempotency index before accepting payment callbacks.
  await require("./db_models/ibe-payment-event.model").init();
  await require("./db_models/booking.model").init();
  const stopPaymentJob = require("./services/ibe-payment-job.service").startIbePaymentJob();
  const server = app.listen(port, () => {
    console.log(`Server is running on port ${port}`);
  });
  server.stopPaymentJob = stopPaymentJob;
  server.once("close", () => { void stopPaymentJob(); });
  return server;
}

if (require.main === module) {
  let server;

  startServer()
    .then((runningServer) => {
      server = runningServer;
    })
    .catch((error) => {
      console.error(`Server failed to start: ${error.message}`);
      process.exitCode = 1;
    });

  async function shutdown(signal) {
    console.log(`${signal} received. Closing server.`);
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      await server.stopPaymentJob?.();
    }
    await disconnectDatabase();
    process.exit(0);
  }

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

module.exports = {
  app,
  startServer
};
