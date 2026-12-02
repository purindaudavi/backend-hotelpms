const mongoose = require("mongoose");

// Permanent delivery receipts: retries must remain safe after a server restart.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  property_id: { type: String, required: true, index: true },
  reservation_id: { type: mongoose.Schema.Types.ObjectId, required: true },
  reservation_no: { type: String, required: true },
  event_id: { type: String, required: true, maxlength: 120 },
  fingerprint: { type: String, required: true },
  provider: { type: String, required: true, maxlength: 80 },
  reference: { type: String, maxlength: 150, default: "" },
  reported_status: { type: String, enum: ["paid", "pending", "failed"], required: true },
  amount: Number,
  currency: String,
  paid_at: Date,
  integration_id: { type: String, required: true },
  outcome: { type: String, enum: ["paid", "pending", "ignored", "review_required"], required: true }
}, { timestamps: { createdAt: "created_at", updatedAt: "updated_at" }, versionKey: false });
schema.index({ property_id: 1, provider: 1, reference: 1 }, {
  unique: true, partialFilterExpression: { reported_status: "paid" }
});
schema.index({ property_id: 1, outcome: 1, created_at: -1 });
module.exports = mongoose.models.IbePaymentEvent || mongoose.model("IbePaymentEvent", schema, "ibe_payment_events");
