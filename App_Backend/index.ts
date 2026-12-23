import cors from "cors";
import express from "express";
import helmetModule from "helmet";
import { rateLimit } from "express-rate-limit";
import http from "node:http";

import myconnectedDatabase from "./config/db.js";
import { env } from "./config/env.js";

import authRoutes from "./routes/auth.routes.js";
import messageRoutes from "./routes/message.routes.js";
import notificationRoutes from "./routes/notification.routes.js";
import { startPushReceiptWorker } from "./services/notification.service.js";

import { InitializeTheSocekt } from "./socket/socket.js";

const myapp = express();
const PORT = env.port;

// ==========================================
// SECURITY MIDDLEWARE
// ==========================================

// Security HTTP headers
// Normalize Helmet's default export across ESM and CJS module resolution.
const helmetExport: unknown = helmetModule;
const helmetFactory = typeof helmetExport === "function"
  ? helmetExport
  : (helmetExport as { default?: unknown } | null)?.default;

if (typeof helmetFactory !== "function") {
  throw new Error("Helmet middleware export is not callable");
}

myapp.use((helmetFactory as () => express.RequestHandler)());

// Prevent excessively large JSON requests
myapp.use(express.json({ limit: "1mb" }));

// Basic CORS configuration
myapp.use(
  cors({
    origin: "*",
  })
);

// General API rate limiter
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    msg: "Too many requests. Please try again later.",
  },
});

myapp.use(apiLimiter);

// ==========================================
// REQUEST LOGGER
// ==========================================

myapp.use((req, _res, next) => {
  console.log(`${req.method} ${req.path}`);
  next();
});

// ==========================================
// ROUTES
// ==========================================

myapp.use("/auth", authRoutes);
myapp.use("/api/messages", messageRoutes);
myapp.use("/api/notifications", notificationRoutes);

// ==========================================
// HEALTH CHECK
// ==========================================

myapp.get("/", (_request, response) => {
  response.status(200).json({
    success: true,
    message: "NexaChat API is running",
  });
});

myapp.get("/health", (_request, response) => {
  response.status(200).json({
    success: true,
    status: "healthy",
  });
});

// ==========================================
// HTTP + SOCKET.IO SERVER
// ==========================================

const myserver = http.createServer(myapp);

InitializeTheSocekt(myserver);

// ==========================================
// DATABASE + SERVER START
// ==========================================

try {
  await myconnectedDatabase();
  startPushReceiptWorker();

  if (!process.env.VERCEL) {
    myserver.listen(PORT, "0.0.0.0", () => {
      console.log(`Server is running on port ${PORT}`);
    });
  }
} catch (error) {
  console.error("Application startup failed:", error);
  process.exit(1);
}

// Vercel uses the exported HTTP server for HTTP and WebSocket requests.
export default myserver;
