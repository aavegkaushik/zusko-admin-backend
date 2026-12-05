import dotenv from 'dotenv'
import {
  isCloudflareWorker,
  getUploadsBaseDir,
} from "./utils/runtime.js";

if (!isCloudflareWorker()) {
  dotenv.config({ override: true });
}
import qrRoutes from "./Routes/qr.routes.js";
import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import compression from 'compression'
import rateLimit from 'express-rate-limit'
import mongoose from 'mongoose'
import morgan from 'morgan'
import businessLeadRoutes from "./Routes/businessLead.routes.js";
// route imports
import authRoutes from './Routes/auth.js'
import auth from './Middleware/auth.middleware.js'
import ordersRoutes from './Routes/orders.js'
import analyticsRoutes from './Routes/analytics.js'
import vendorStats from './Routes/vendorStats.js'
import invoiceRoutes from "./Routes/invoice.js"
import settingsRoutes from './Routes/settings.js'
import vendorProfileRoutes from './Routes/vendor.profile.js'
import careerRoutes from "./Routes/career.routes.js";
import paymentRoutes from "./Routes/payment.js";
import businessQuoteRoutes from "./Routes/businessQuote.route.js";
import pricingRoutes from "./Routes/pricing.js";
import couponRoutes from "./Routes/coupon.routes.js";
import promotionRoutes from "./Routes/promotion.routes.js";
import deliveryPartnerRoutes from "./Routes/deliveryPartner.routes.js";
import adminRiderRoutes from "./Routes/adminRider.routes.js";
import { initSocket } from "./socket.js";
import { startOrderWatcher, stopOrderWatcher } from "./services/orderWatcher.js";
import { initRedis, closeRedisConnection } from "./config/redis.js";
import { metricsMiddleware, getPerformanceReport } from "./services/metrics.service.js";
// import paymentWebhookRoutes from "./Routes/payment.webhook.js";
// --- Config (from env) ---

if (!isCloudflareWorker()) {
  dotenv.config();
}

// --- Express app ---
const app = express()

app.set(
  "trust proxy",
  isCloudflareWorker() ? 1 : process.env.TRUST_PROXY || "loopback"
);

// basic security + dev helpers
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "blob:"],
        connectSrc: [
          "'self'",
          "http://localhost:5173",
          "http://localhost:4000",
        ],
        frameSrc: [
          "'self'",
          "http://localhost:4000",
        ],
        frameAncestors: [
          "'self'",
          "http://localhost:5173",
        ],
      },
    },
  })
);
const baseAllowedOrigins = [
  "http://localhost:5173",
  "http://localhost:5174",
  "http://localhost:5175",
  "https://zusko.in",
  "https://www.zusko.in",
  "https://rider.zusko.in",
  "https://zusko-rider.pages.dev",
  "https://admin.zusko.in",
  "https://business.zusko.in",
  "https://adminzusko.vercel.app",
  "https://zusko-admin-api.zusko.workers.dev",
];

function getAllowedOrigins() {
  const extra = String(process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return Array.from(new Set([...baseAllowedOrigins, ...extra]));
}

app.use(
  cors({
    origin(origin, callback) {
      // Allow requests without an Origin (Postman, curl, server-to-server)
      if (!origin) {
        return callback(null, true);
      }

      const normalized = String(origin).trim().replace(/\/+$/, "");
      if (getAllowedOrigins().includes(normalized)) {
        return callback(null, true);
      }

      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-CSRF-Token",
      "Idempotency-Key",
    ],
  })
);

// High-performance gzip response compression in Node (Cloudflare edge compresses Workers responses)
if (!isCloudflareWorker()) {
  app.use(compression());
}

// Latency & performance tracking middleware
app.use(metricsMiddleware);

app.use(
  express.json({
    verify: (req, res, buf) => {
      if (
        req.originalUrl === "/api/payment/razorpay/webhook"
      ) {
        req.rawBody = Buffer.from(buf);
      }
    },
  })
);
app.use(express.urlencoded({ extended: true }))
if (!isCloudflareWorker() && process.env.NODE_ENV === 'development') {
  app.use(morgan('dev'))
}

// rate limiter: basic protection for APIs
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 min
  max: 120, // limit each IP to 120 requests per windowMs
  standardHeaders: true,
  legacyHeaders: false,
})
app.use('/api', apiLimiter)
app.use("/uploads", express.static(getUploadsBaseDir()));

// --- Health check ---
app.get('/healthz', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() })
})

// --- Performance Monitoring (Internal Admin Protected) ---
app.get("/api/performance", auth, async (req, res) => {
  try {
    const role = req.user?.role?.toLowerCase();
    if (!["admin", "superadmin"].includes(role)) {
      return res.status(403).json({ message: "Forbidden: Admin access required" });
    }
    const report = await getPerformanceReport();
    res.json({ ok: true, data: report });
  } catch (err) {
    res.status(500).json({ message: "Failed to generate performance report", error: err.message });
  }
});

// --- Mount API routes (implement these files next) ---
app.use('/api/auth', authRoutes)         // auth: register / login
app.use('/api/orders', ordersRoutes)     // orders CRUD + vendor scoping
app.use('/api/analytics', analyticsRoutes) // order aggregations
app.use("/api/vendors", vendorStats)
app.use("/api/vendor", vendorStats)      // alias for singular routes like /api/vendor/dashboard/bootstrap
app.use("/api", invoiceRoutes)
app.use("/api/qr", qrRoutes);
app.use("/api/settings", settingsRoutes);
app.use("/api/vendors", vendorProfileRoutes);
app.use("/api/careers", careerRoutes)
app.use("/api/payment", paymentRoutes);
app.use("/api/pricing", pricingRoutes);
app.use("/api/coupons", couponRoutes);
app.use("/api/promotions", promotionRoutes);
app.use("/promotions", promotionRoutes);
app.use("/api/delivery-partners", deliveryPartnerRoutes);
app.use("/delivery-partners", deliveryPartnerRoutes);
app.use("/api/admin", adminRiderRoutes);

app.use(
  "/api/business-leads",
  businessLeadRoutes
);
app.use(
   "/api/business-quotes",
   businessQuoteRoutes
);

// --- 404 handler ---
app.use((req, res, next) => {
  res.status(404).json({ message: 'Not Found' })
})

// --- Error handler ---
app.use((err, req, res, next) => {
  console.error(err) // consider better logging in production (pino/winston)
  const status = err.status || 500
  const payload = {
    message: err.message || 'Internal Server Error',
  }
  if (process.env.NODE_ENV === 'development') payload.stack = err.stack
  res.status(status).json(payload)
})

// --- MongoDB connection with retry/backoff ---
async function connectWithRetry(uri = process.env.MONGO_URI, retries = 5, delay = 2000) {
  const targetUri = (uri || process.env.MONGO_URI || "").trim();
  if (!targetUri) {
    const err = new Error("MONGO_URI is not set in environment");
    console.error("ERROR:", err.message);
    if (!isCloudflareWorker()) {
      process.exit(1);
    }
    throw err;
  }

  if (mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  const inWorker = isCloudflareWorker();
  const maxPool = Number(process.env.MONGO_MAX_POOL_SIZE) || (inWorker ? 5 : 50);
  const minPool = Number(process.env.MONGO_MIN_POOL_SIZE) || (inWorker ? 1 : 10);

  for (let i = 0; i < retries; i++) {
    try {
      await mongoose.connect(targetUri, {
        maxPoolSize: maxPool,
        minPoolSize: minPool,
        socketTimeoutMS: inWorker ? 30000 : 45000,
        serverSelectionTimeoutMS: inWorker ? 8000 : 5000,
      })
      console.log(`MongoDB connected with optimized connection pooling (maxPool: ${maxPool})`)
      return mongoose.connection;
    } catch (err) {
      console.error(`Mongo connection attempt ${i + 1} failed:`, err.message)
      if (i < retries - 1) {
        console.log(`Retrying in ${delay}ms...`)
        // exponential backoff
        await new Promise((r) => setTimeout(r, delay))
        delay *= 2
      } else {
        console.error('Could not connect to MongoDB.')
        if (!inWorker) {
          process.exit(1)
        }
        throw err;
      }
    }
  }
}

// --- Start server after DB connected ---
async function start() {
  await connectWithRetry(process.env.MONGO_URI)

  // Initialize centralized Redis in-memory cache
  initRedis();

  const server = app.listen(process.env.PORT, () => {
    console.log(`Server listening on port ${process.env.PORT}`);
  });

  // Initialize Socket.IO on the same HTTP server
  initSocket(server);

  console.log("🔌 Socket.IO initialized");

  // Start real-time order watcher (MongoDB Change Streams + resilient polling fallback)
  startOrderWatcher();

  // Graceful shutdown
  const shutdown = async (signal) => {
    console.log(`\nReceived ${signal}. Closing server...`)
    stopOrderWatcher();
    await closeRedisConnection();
    server.close(async (err) => {
      if (err) {
        console.error('Error closing server', err)
        process.exit(1)
      }
      try {
        await mongoose.disconnect()
        console.log('MongoDB disconnected')
        process.exit(0)
      } catch (e) {
        console.error('Error during mongoose.disconnect', e)
        process.exit(1)
      }
    })
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
}

if (!isCloudflareWorker() && process.env.DISABLE_AUTO_START !== "true") {
  start().catch((err) => {
    console.error('Failed to start server', err)
    process.exit(1)
  })
}

export { app, connectWithRetry, initRedis, initSocket };
export default app;
