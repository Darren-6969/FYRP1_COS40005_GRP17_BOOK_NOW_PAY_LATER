import "./instrument.js";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import dotenv from "dotenv";
import licenceRoutes from "./routes/licence_routes.js";

import authRoutes       from "./routes/auth_routes.js";
import dashboardRoutes  from "./routes/dashboard_routes.js";
import bookingRoutes    from "./routes/booking_routes.js";
import listingRoutes    from "./routes/listing_routes.js";
import branchRoutes     from "./routes/branch_routes.js";
import paymentRoutes    from "./routes/payment_routes.js";
import receiptRoutes    from "./routes/receipt_routes.js";
import invoiceRoutes    from "./routes/invoice_routes.js";
import operatorRoutes   from "./routes/operator_routes.js";
import configRoutes     from "./routes/config_routes.js";
import logRoutes        from "./routes/log_routes.js";
import customerRoutes   from "./routes/customer_routes.js";
import creditRoutes     from "./routes/credit_routes.js";
import stripeRoutes     from "./routes/stripe_routes.js";
import emailRoutes      from "./routes/email_routes.js";
import cronRoutes       from "./routes/cron_routes.js";
import refundRoutes     from "./routes/refund_routes.js";
import testItemRoutes   from "./routes/test_item_routes.js"; // TEST-ITEM-MISC: delete with the test item
import hostRoutes       from "./routes/host_routes.js";
import uploadRoutes     from "./routes/upload_routes.js";
import operatorApplicationRoutes from "./routes/operator_application_routes.js";
import carsxeRoutes from "./routes/carsxe_routes.js";
import publicRoutes from "./routes/public_routes.js";
import policyRoutes from "./routes/policy_routes.js";
import supportRoutes from "./routes/support_routes.js";
import adminCustomerRoutes from "./routes/admin_customer_routes.js";
import aiAdminRoutes from "./routes/ai_admin_routes.js";

import { errorHandler }  from "./middlewares/errorHandler.js";
import { requestLogger } from "./middlewares/logger_middleware.js";
import { generalLimiter } from "./middlewares/rate_limit_middleware.js";

import { getOperatorOrigins } from "./config/originCache.js";
import { operatorActivityMiddleware } from "./services/operator_activity_service.js";
import { analyticsContextMiddleware } from "./services/analytics_service.js";
import "./jobs/jobQueue_worker.js";
import { MEDIA_ROOT } from "./services/media_storage.js";
import {
  privateFileContentType,
  privateStorageEnabled,
  resolvePrivatePath,
  verifyPrivateFileToken,
} from "./services/private_file_storage.js";
dotenv.config();

const app = express();

// Vercel/other proxies sit in front of the app; needed for correct client IP
// (used by express-rate-limit and for accurate logging).
app.set("trust proxy", 1);
app.use(requestLogger);

function requiredEnvStatus() {
  const required = ["DATABASE_URL", "JWT_SECRET", "FRONTEND_URL"];
  const missing = required.filter((key) => !process.env[key]);

  if (missing.length > 0) {
    console.warn(`[CONFIG] Missing required environment variables: ${missing.join(", ")}`);
  }

  return { ok: missing.length === 0, missing };
}

requiredEnvStatus();

// ── JWT secret strength guard (OWASP A02 2025 / NIST SP 800-63B) ─────────────
// Detects placeholder secrets before a token is ever issued, so misconfigured
// deployments fail loudly at startup rather than silently accepting weak tokens.
(function warnWeakJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret) return; // already reported by requiredEnvStatus
  if (secret.length < 32) {
    console.warn("[SECURITY] JWT_SECRET is shorter than 32 characters. Use at least 256 bits (32 random bytes).");
  }
  const knownWeak = ["secret", "changeme", "password", "bnpl", "test", "dev", "1234", "admin"];
  if (knownWeak.some((w) => secret.toLowerCase().includes(w))) {
    console.warn("[SECURITY] JWT_SECRET appears to be a low-entropy placeholder. Replace it with a cryptographically random value before going to production.");
  }
}());

// ── Security headers (OWASP A05 2025 / PCI DSS Req 6.3) ─────────────────────
app.use(
  helmet({
    // Content-Security-Policy: restrict resource origins
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: ["'self'", "https:", "wss:"],
        frameAncestors: ["'none'"],
        frameSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        upgradeInsecureRequests: [],
      },
    },
    // HSTS – force HTTPS for 1 year (PCI DSS Req 4.2 / GDPR Art. 32)
    strictTransportSecurity: {
      maxAge: 31_536_000,
      includeSubDomains: true,
      preload: true,
    },
    // Prevent MIME sniffing (OWASP A03)
    noSniff: true,
    // Deny framing – click-jacking protection
    frameguard: { action: "deny" },
    // Remove X-Powered-By fingerprint
    hidePoweredBy: true,
    // XSS filter (legacy browsers)
    xssFilter: true,
    // Referrer policy – do not leak URL to third parties (GDPR)
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    // Prevent cross-origin resource leaks
    crossOriginResourcePolicy: { policy: "same-origin" },
    crossOriginOpenerPolicy: { policy: "same-origin" },
  })
);

// Helmet does not configure every browser feature policy consistently across
// releases, so set the current Permissions-Policy header explicitly.
app.use((_req, res, next) => {
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()"
  );
  next();
});

// ── Public media (listing images, operator logos) ───────────────────────────
// Served only when local media storage is enabled (Dokploy volume).
// Placed before CORS and rate limiting: <img> loads need neither, and the
// client's embed site must be able to display these images (CORP override).
if (MEDIA_ROOT) {
  app.use(
    "/media",
    (_req, res, next) => {
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      // Public images only, no credentials: allowing any site to read them lets
      // the web app copy a logo into a downloaded receipt or invoice PDF.
      res.setHeader("Access-Control-Allow-Origin", "*");
      next();
    },
    express.static(MEDIA_ROOT, {
      maxAge: "30d",
      immutable: true,
      index: false,
      dotfiles: "deny",
    }),
    (_req, res) => res.status(404).end()
  );
}

// ── Private files (payment receipts) ────────────────────────────────────────
// Only through a short-lived signed link (private_file_storage.js), which
// the API puts in responses for people allowed to see the file. An invalid,
// tampered or expired link gets the same 404 as a missing file. Before CORS
// for the same reason as /media: the web app shows these in <img>.
app.get("/files/:token", async (req, res) => {
  const key = verifyPrivateFileToken(req.params.token);
  if (!key || !privateStorageEnabled()) return res.status(404).end();

  let fullPath;
  try {
    fullPath = resolvePrivatePath(key);
  } catch {
    return res.status(404).end();
  }

  res.setHeader("Content-Type", privateFileContentType(key));
  res.setHeader("Cache-Control", "private, max-age=300");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.sendFile(fullPath, { dotfiles: "deny" }, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

// ── CORS ─────────────────────────────────────────────────────────────────────
const allowedOrigins = [
  process.env.FRONTEND_URL,
  "http://localhost:5173",
  "http://localhost:3000",

  // Expo React Native Web Development
  "http://localhost:8081",
  
  "https://bnpl-frontend-brown.vercel.app",
  "https://newfrontbnplplatform.vercel.app",
].filter(Boolean);

async function isAllowedOrigin(origin) {
  // OWASP A07 2025 – restrict null/absent origin to non-production environments only.
  // A missing Origin is typical of server-to-server calls (curl, cron jobs); in production
  // those callers must present a valid Origin or use an API key instead.
  if (!origin) return process.env.NODE_ENV !== "production";
  if (allowedOrigins.includes(origin)) return true;

  // Allow preview deployments only outside production
  if (
    process.env.NODE_ENV !== "production" &&
    /^https:\/\/[a-z0-9-]+-darren-6969s-projects\.vercel\.app$/.test(origin)
  ) {
    return true;
  }

  // DB-driven: any active operator's registered embed origin (cached).
  const operatorOrigins = await getOperatorOrigins();
  if (operatorOrigins.has(origin)) return true;

  return false;
}

const corsOptions = {
  origin: (origin, callback) => {
    // Native mobile apps / Expo Go may not send an Origin header.
    if (!origin) {
      return callback(null, true);
    }

    isAllowedOrigin(origin)
      .then((ok) =>
        ok
          ? callback(null, true)
          : callback(new Error(`CORS: origin ${origin} not allowed`))
      )
      .catch((err) => callback(err));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "x-bnpl-api-key", "Idempotency-Key", "X-Request-ID"],
  exposedHeaders: ["RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset", "X-Request-ID"],
};

// #19: apply the SAME strict origin check to preflight requests
app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

// ── Global rate limiting (OWASP A05 2025) ───────────────────────────────────
app.use(generalLimiter);

// ── Stripe webhook – must come BEFORE express.json() ────────────────────────
app.use("/api/stripe", stripeRoutes);

// ── Body parsing ─────────────────────────────────────────────────────────────
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "5mb" }));

// ── Static uploads – development only; staging and production use object storage ─
// Explicitly check for "development" so that a missing or non-standard NODE_ENV
// (e.g. "staging", "test") does NOT accidentally serve local upload files.
// OWASP A05 2025 – avoid accidental file exposure in non-development environments.
if (process.env.NODE_ENV === "development") {
  app.use("/uploads", express.static("uploads"));
}

// ── Health check ─────────────────────────────────────────────────────────────
app.get("/", (_req, res) => {
  res.json({ message: "BNPL API is running", version: "1.0.0", status: "ok" });
});

app.get("/health", (_req, res) => {
  const config = requiredEnvStatus();
  // OWASP A05 2025 – do not expose configuration details (missing env-var names) in production.
  // The missing list is useful for local dev; in production only the aggregated status is safe to return.
  const isProduction = process.env.NODE_ENV === "production";
  res.status(config.ok ? 200 : 503).json({
    status: config.ok ? "ok" : "degraded",
    timestamp: new Date().toISOString(),
    ...(isProduction ? {} : { config }),
  });
});

// ── Operator activity (FR-SUB-004) ──────────────────────────────────────────
// Any saved action by an operator user refreshes their 90-day activity window.
app.use(operatorActivityMiddleware());

// ── Product events (FR-ANL-002) ──────────────────────────────────────────────
// Lets an event raised anywhere under a request wait until the response has gone out.
app.use(analyticsContextMiddleware);

// ── API routes ───────────────────────────────────────────────────────────────
app.use("/api/auth",      authRoutes);
app.use("/api/operator-applications", operatorApplicationRoutes);
app.use("/api/licence-verification", licenceRoutes);
app.use("/api/dashboard", dashboardRoutes);
app.use("/api/bookings",  bookingRoutes);
app.use("/api/operators/listings", listingRoutes);
app.use("/api/operators/branches", branchRoutes);
app.use("/api/payments",  paymentRoutes);
app.use("/api/refunds",   refundRoutes);
app.use("/api/test-items", testItemRoutes); // TEST-ITEM-MISC: delete with the test item
app.use("/api/receipts",  receiptRoutes);
app.use("/api/invoices",  invoiceRoutes);
app.use("/api/operators", operatorRoutes);
app.use("/api/uploads",   uploadRoutes);
app.use("/api/config",    configRoutes);
app.use("/api/logs",      logRoutes);
app.use("/api/customer",  customerRoutes);
app.use("/api/credit",    creditRoutes);
app.use("/api/emails",    emailRoutes);
app.use("/api/cron",      cronRoutes);
app.use("/api/host",      hostRoutes);
app.use("/api/carsxe",    carsxeRoutes);
app.use("/api/public",    publicRoutes);
app.use("/api/policies",  policyRoutes);
app.use("/api/support",   supportRoutes);
app.use("/api/admin/customers", adminCustomerRoutes);
app.use("/api/ai-admin",  aiAdminRoutes);

// ── Error handler ────────────────────────────────────────────────────────────
app.use((req, _res, next) => {
  const error = new Error("Route not found");
  error.statusCode = 404;
  error.appCode = "NOT_FOUND";
  next(error); 
});
app.use(errorHandler);

export default app;
