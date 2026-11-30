import "./env.js";
import { join } from "path";
import express, { Request, Response } from "express";
import cors from "cors";
import { StatusCode } from "./types/statusCode.js";
import helmet from "helmet";
import authrouter from "./routes/auth/auth.routes.js";
import vehiclerouter from "./routes/public/vehicle.routes.js";
import cookieParser from "cookie-parser";
import passport, { initializePassport } from "./utils/passport/google.js";
import paymentrouter from "./routes/payment/payment.routes.js";
import userrouter from "./routes/user/user.routes.js";
import employeerouter from "./routes/employee/employee.routes.js";
import branchManagerRouter from "./routes/branchManger/branchManager.routes.js";
import adminRouter from "./routes/admin/admin.routes.js";
import invoiceRouter from "./routes/invoice/invoice.routes.js";
import receiptRouter from "./routes/receipt/receipt.routes.js";
import configRouter from "./routes/public/config.routes.js";
import { initImageWorker } from "./jobs/image.worker.js";
import { initCleanupWorker } from "./jobs/cleanup.worker.js";
import { initFileCleanupWorker } from "./jobs/fileCleanup.worker.js";
import { initBookingExpiryWorker } from "./jobs/bookingExpiry.worker.js";
import { initInvoiceWorker } from "./jobs/invoice.worker.js";
import { initDelayedCashAlertWorker } from "./jobs/delayedCashAlert.worker.js";
import { initInsuranceAlertWorker } from "./jobs/insurance-alert.worker.js";
import { initNoShowAutoCancelWorker } from "./jobs/noShowAutoCancel.worker.js";
import { initNotificationWorker } from "./jobs/notification.worker.js";
import { initCashShiftAutoCloseWorker } from "./jobs/cashShiftAutoClose.worker.js";
import { initNextBookingAtRiskWorker } from "./jobs/nextBookingAtRisk.worker.js";
import insuranceAlertRouter from "./routes/insurance-alert/insurance-alert.routes.js";
import { hideFestivalPricing } from "./middlewares/hideFestivalPricing.middleware.js";
import fs from "fs";
import { getRedis } from "./lib/redisconfig.js";

// Ensure uploads directory exists at project root (where server is typically started)
const uploadsDir = join(process.cwd(), "uploads");
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
  console.log(`[Startup] Created missing uploads directory at: ${uploadsDir}`);
}

// Initialize passport AFTER env vars are loaded
initializePassport();

// Initialize all workers AFTER env vars are loaded
initImageWorker();
initCleanupWorker();
initFileCleanupWorker();
initBookingExpiryWorker();
initInvoiceWorker();
initDelayedCashAlertWorker();
initInsuranceAlertWorker();
initNoShowAutoCancelWorker();
initNotificationWorker();
initCashShiftAutoCloseWorker();
initNextBookingAtRiskWorker();

const app = express();

// nginx on the same host forwards every request, so trust X-Forwarded-For only
// from loopback: req.ip becomes the address nginx saw instead of 127.0.0.1 for
// everyone. Behind Cloudflare that is still an edge IP; see utils/clientIp.ts.
app.set("trust proxy", "loopback");

app.use(
  cors({
    origin: [
      "http://localhost:5173",
      "https://WUWrentals-staging.office-09d.workers.dev",
      "https://whatuwantrentals.com",
      "https://www.whatuwantrentals.com",
    ],
    credentials: true,
  }),
);
// Razorpay signs the raw bytes, so this route must keep its body unparsed.
// Mounted before express.json(), which skips a body another parser already read.
app.use("/api/payment/razorpay/webhook", express.raw({ type: "application/json" }));
app.use(express.json());
app.use(cookieParser());
app.use(
  helmet({
    crossOriginResourcePolicy: false,
  }),
);
app.use(passport.initialize());
app.use("/api/auth", authrouter);
// Customer-facing: festival pricing details never leave these (only final prices)
app.use("/api/public", hideFestivalPricing, vehiclerouter);
app.use("/api/payment", paymentrouter);
app.use("/api/user", hideFestivalPricing, userrouter);
app.use("/api/employee", employeerouter);
app.use("/api/branchManager", branchManagerRouter);
app.use("/api/admin", adminRouter);
app.use("/api/invoices", invoiceRouter);
app.use("/api/receipts", receiptRouter);
app.use("/api/insurance-alerts", insuranceAlertRouter);
app.use("/api/config", configRouter);

app.get("/health", (req: Request, res: Response) => {
  return res.status(StatusCode.OK).json({
    uptime: process.uptime(),
    message: "Server is running",
    date: new Date(),
  });
});

// Connect the shared Redis client eagerly so the first request does not race it.
try {
  getRedis();
} catch (e) {
  console.warn("[Redis] eager connect skipped:", (e as Error).message);
}

app.listen(process.env._PORT, () => {
  console.log(`The Server is Running on ${process.env._PORT}`);
});
