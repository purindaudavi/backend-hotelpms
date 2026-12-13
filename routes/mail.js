const express = require("express");
const nodemailer = require("nodemailer");
const { resolveEmailTemplate } = require("../services/email-template.service");
const { hotelEmailVariables } = require("../services/hotel-email.service");

const router = express.Router();
const transporter = nodemailer.createTransport({
  host: process.env.MAIL_HOST,
  port: Number(process.env.MAIL_PORT),
  secure: true,
  auth: { user: process.env.MAIL_USER, pass: process.env.MAIL_PASSWORD }
});

function createDeliveryReport(info) {
  const accepted = (info.accepted || []).map(String);
  const rejected = (info.rejected || []).map(String);
  const pending = (info.pending || []).map(String);
  return {
    status: rejected.length && !accepted.length ? "rejected" : pending.length ? "queued" : "accepted",
    messageId: info.messageId || "", response: info.response || "",
    accepted, rejected, pending
  };
}

const categories = [
  ["confirmation", "confirmation", ["mail", "name", "checkin", "checkout", "duration", "rooms", "payment", "total", "sperequest"]],
  ["check-in", "check-in", ["mail", "name", "reservation", "checkin", "checkout", "nights", "rooms", "sperequest", "timelocation"]],
  ["check-out", "check-out", ["mail", "name", "reservation", "checkin", "checkout", "duration", "finaltotal", "payment"]],
  ["cancellation", "cancellation", ["mail", "name", "reservation", "originalcheckin", "originalcheckout"]],
  ["remind", "reminder", ["mail", "name", "reservation", "checkin", "checkout", "nights", "rooms", "balance", "spereq"]],
  ["no-show", "no-show", ["mail", "name", "reservation", "checkin", "checkout", "rooms", "total", "payment"]],
  ["general", "general", ["mail", "name", "subject", "message"]]
];

for (const [path, category, required] of categories) {
  router.post("/mail/" + path, async (req, res) => {
    if (category === "general") req.body = { subject: "General Information", message: "This is a general notification.", ...req.body };
    const missing = required.filter((field) => req.body?.[field] === undefined || req.body[field] === null || req.body[field] === "");
    if (missing.length) return res.status(400).json({ message: "Required email details are missing. Supply " + missing.join(", ") + "." });
    try {
      const variables = await hotelEmailVariables(req, category);
      const email = await resolveEmailTemplate({
        propertyId: req.authorizedProperty.property_id, category, variables
      });
      const options = {
        from: { name: variables.hotelName, address: process.env.MAIL_USER },
        ...(variables.hotelEmail ? { replyTo: variables.hotelEmail } : {}),
        to: req.body.mail, subject: email.subject, text: email.text, html: email.html
      };
      const delivery = createDeliveryReport(await transporter.sendMail(options));
      console.info("SMTP delivery handoff", { to: options.to, subject: options.subject, ...delivery });
      return res.status(200).json({ message: category + " email accepted by SMTP server", delivery });
    } catch (error) {
      if (error.statusCode) return res.status(error.statusCode).json({ message: error.message });
      console.error(error);
      return res.status(500).json({ message: category + " email could not be sent" });
    }
  });
}

module.exports = router;
