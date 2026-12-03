import nodemailer from "nodemailer";
import fs from "fs";
import dotenv from "dotenv";

dotenv.config();

// ─── Pooled SMTP transporter ────────────────────────────────────────────────
// Reads MAIL_HOST, MAIL_PORT, MAIL_SECURE, MAIL_SERVICE, MAIL_USER, MAIL_PASSWORD
// from .env (with safe cPanel defaults for mail.rsblko.in:465 SSL).
const mailHost = process.env.MAIL_HOST || "mail.rsblko.in";
const mailPort = Number(process.env.MAIL_PORT || 465);
const mailSecure = process.env.MAIL_SECURE !== undefined
  ? process.env.MAIL_SECURE === "true"
  : mailPort === 465;

const transporterConfig = {
  pool: true,            // ← reuse connection instead of reconnecting each time
  maxConnections: 2,     // ← cap concurrent connections
  maxMessages: Infinity,
  rateDelta: 5000,       // sliding window in ms
  rateLimit: 3,          // max messages per rateDelta window
  auth: {
    user: process.env.MAIL_USER,
    pass: process.env.MAIL_PASSWORD,
  },
};

if (process.env.MAIL_SERVICE) {
  transporterConfig.service = process.env.MAIL_SERVICE;
} else {
  transporterConfig.host = mailHost;
  transporterConfig.port = mailPort;
  transporterConfig.secure = mailSecure;
}

const transporter = nodemailer.createTransport(transporterConfig);

// Log transporter events for debugging
transporter.on("error", (err) => {
  console.error("[Mailer] Transporter error:", err.message);
});

// ─── Retry helper ───────────────────────────────────────────────────────────
// Retries on transient SMTP errors (connection reset, timeout, 4xx codes).
// Permanent failures (5xx auth, bad recipient) are NOT retried.
const RETRY_DELAYS = [5_000, 15_000, 30_000]; // ms between attempts

async function sendWithRetry(mailOptions, attempt = 0) {
  try {
    const info = await transporter.sendMail(mailOptions);
    return info;
  } catch (err) {
    const isTransient =
      err.code === "ECONNECTION"  ||
      err.code === "ETIMEDOUT"    ||
      err.code === "ECONNRESET"   ||
      err.code === "ESOCKET"      ||
      (err.responseCode >= 400 && err.responseCode < 500); // 4xx SMTP = transient

    if (isTransient && attempt < RETRY_DELAYS.length) {
      const delay = RETRY_DELAYS[attempt];
      console.warn(
        `[Mailer] Transient error on attempt ${attempt + 1} — retrying in ${delay / 1000}s. ` +
        `Error: ${err.message}`
      );
      await new Promise((r) => setTimeout(r, delay));
      return sendWithRetry(mailOptions, attempt + 1);
    }
    // Permanent failure or retries exhausted — rethrow
    throw err;
  }
}

// ─── Public sendMail ─────────────────────────────────────────────────────────
export const sendMail = async ({ to, subject, html, attachments = [], cc }) => {
  try {
    if (!to || to.length === 0) return;

    // Log attachment summary so oversized emails are easy to spot in logs
    if (attachments.length > 0) {
      let totalBytes = 0;
      for (const att of attachments) {
        if (att.path) {
          try { totalBytes += fs.statSync(att.path).size; } catch (_) {}
        } else if (att.content) {
          totalBytes += Buffer.byteLength(att.content);
        }
      }
      console.log(
        `[Mailer] Sending "${subject}" → ${Array.isArray(to) ? to.join(", ") : to} | ` +
        `${attachments.length} attachment(s), ~${(totalBytes / 1024).toFixed(0)} KB total`
      );
    }

    const mailOptions = {
      from: {
        name: process.env.MAIL_FROM_NAME || "RSB Dispatch System",
        address: process.env.MAIL_USER,
      },
      to:          Array.isArray(to) ? to.join(",") : to,
      subject,
      html,
      attachments,
    };

    const replyTo = process.env.MAIL_REPLY_TO || process.env.MAIL_FROM_ADDRESS;
    if (replyTo && replyTo !== process.env.MAIL_USER) {
      mailOptions.replyTo = replyTo;
    }

    if (cc) {
      mailOptions.cc = Array.isArray(cc) ? cc.join(",") : cc;
    }

    const info = await sendWithRetry(mailOptions);
    console.log("[Mailer] Message sent:", info.messageId);
    return info;
  } catch (error) {
    console.error("[Mailer] Failed to send email:", error.message || error);
    // Re-throw so callers (cron jobs) can catch and log per-report
    throw error;
  }
};
