import { Router } from "express";
import { handleImageUpload } from "../../middlewares/upload.middleware.js";
import { PAYMENT_PROOF_MAX_BYTES } from "../../services/payment/payment-proof.service.js";
import { Login } from "../../controller/admin/auth.controller.js";
import { AdminCheck } from "../../middlewares/adminCheck.middleware.js";
import {
  GetFleetUtilization,
  GetFleetIdle,
  GetFleetProfitability,
  GetFleetKm,
  GetFleetDamage,
  GetFleetDowntime,
  GetFleetDocumentExpiry,
  ListVehicleExpenses,
  CreateVehicleExpense,
  UpdateVehicleExpense,
  DeleteVehicleExpense,
} from "../../controller/admin/fleetReports.controller.js";
import {
  makeForgotPasswordController,
  resetPasswordController,
} from "../../services/passwordReset/passwordReset.controller.js";
import {
  makeForgotPasswordSmsController,
  makeResetPasswordSmsController,
} from "../../services/passwordReset/smsReset.controller.js";
import { Role as ResetRole } from "@repo/database/client";
import {
  GetEmailDiagnostics,
  SendTestEmail,
  SendTestSms,
} from "../../controller/admin/diagnostics.controller.js";
import { makeRecoveryPhoneHandlers } from "../../services/passwordReset/recoveryPhone.controller.js";
import {
  GetAllBranches,
  CreateBranch,
  EditBranch,
  DeleteBranch,
} from "../../controller/admin/branch.controller.js";
import {
  GetBranchManagers,
  CreateBranchManager,
  UpdateBranchManager,
  SetBranchManagerStatus,
} from "../../controller/admin/branchManager.controller.js";
import { GetBranchRevenue } from "../../controller/admin/report.controller.js";
import {
  GetRevenueTrends,
  GetRevenueByCategory,
  GetKPISummary,
  GetPaymentMethodBreakdown,
} from "../../controller/admin/analytics.controller.js";
import { GetDailySummary } from "../../controller/admin/dailySummaryController.js";
import { GetSalesReport } from "../../controller/admin/salesReportController.js";
import { GetVehicleHistory } from "../../controller/admin/vehicleHistoryController.js";
import { GetVehicleReportList } from "../../controller/admin/vehicleReportController.js";
import { GetVehicleAvailability } from "../../controller/admin/vehicleAvailabilityController.js";
import { GetInsurancePermitExpiry } from "../../controller/admin/insurancePermitController.js";
import { GetCollectionReport } from "../../controller/admin/collectionReportController.js";
import { GetFleetExecutiveReport } from "../../controller/admin/fleetExecutiveController.js";
import { GetGSTReport } from "../../controller/admin/gstReportController.js";
import { GetInvoiceReport } from "../../controller/admin/invoiceReportController.js";
import { GetReceiptReport } from "../../controller/admin/receiptReportController.js";
import { GetCustomerReport } from "../../controller/admin/customerReportController.js";
import { GetReportFilterOptions } from "../../controller/admin/reports/filterOptions.controller.js";
import { GetDashboardHome } from "../../controller/admin/reports/dashboardHome.controller.js";
// rpt-finance
import {
  GetFinanceRevenue,
  GetFinanceCollections,
  GetFinanceDues,
  GetFinanceDeposits,
  GetFinanceDiscountsRefunds,
} from "../../controller/admin/financeReports.controller.js";
import { GetWaiversReport } from "../../controller/admin/waiversReport.controller.js";
// rpt-bookings
import {
  GetBookingSummaryReport,
  GetCancellationsReport,
  GetBookingSourceReport,
  GetDurationLeadTimeReport,
  GetExtensionsLateReport,
  GetCustomerSummaryReport,
  GetCustomerLtvReport,
  GetBranchComparisonReport,
  GetStaffActivityReport,
} from "../../controller/admin/reports/bookingReports.controller.js";
import { GetAllCategories } from "../../controller/admin/category.controller.js";
import { getGlobalKpiStats } from "../../controller/admin/globalKpi.controller.js";
import { GetAllVehicles, UpdateVehicleUseCases } from "../../controller/admin/vehicle.controller.js";
import featureFlagRouter from "./feature-flag.routes.js";
import auditRouter from "./audit.routes.js";
import staffActivityRouter from "./staffActivity.routes.js";
import discountRouter from "./discount.routes.js";
import paymentRouter from "./payment.routes.js";
import whatsappConfigRouter from "./whatsapp-config.routes.js";
import userTransferRouter from "./userTransfer.routes.js";
import vehicleTransferRouter from "./vehicleTransfer.routes.js";
import {
  AdminListSpecialRules,
  AdminGetSpecialRuleOptions,
  AdminPreviewSpecialRule,
  AdminCreateSpecialRule,
  AdminUpdateSpecialRule,
  AdminDeleteSpecialRule,
} from "../../controller/admin/special-pricing.controller.js";
import {
  AdminListBookingLocks,
  AdminGetBookingLockOptions,
  AdminPreviewBookingLock,
  AdminCreateBookingLock,
  AdminCancelBookingLock,
} from "../../controller/admin/booking-lock.controller.js";
import {
  upsertBranchSchedule,
  updateBranchGrace,
  getAdminBranchSchedule,
} from "../../controller/admin/branchSchedule.controller.js";
import {
  AdminGetCustomerRefundOptions,
  AdminRecordCustomerRefund,
  AdminUploadRefundProof,
} from "../../controller/branchManager/customer-refund.controller.js";
import { AdminListBookingPayments, AdminVoidPayment } from "../../controller/branchManager/payment-void.controller.js";

const router: Router = Router();

router.post("/auth/login", Login);
router.post("/auth/forgot-password", makeForgotPasswordController("admin"));
router.post("/auth/reset-password", resetPasswordController);
// Admin reset by SMS code, public, ADMIN accounts only.
router.post("/auth/sms/forgot-password", makeForgotPasswordSmsController([ResetRole.ADMIN]));
router.post("/auth/sms/reset-password", makeResetPasswordSmsController([ResetRole.ADMIN]));
// Email / SMS delivery diagnostics.
router.get("/diagnostics/email", AdminCheck, GetEmailDiagnostics);
router.post("/diagnostics/email/test", AdminCheck, SendTestEmail);
router.post("/diagnostics/sms/test", AdminCheck, SendTestSms);
// The admin's own recovery mobile number (where an SMS reset code goes).
const adminRecoveryPhone = makeRecoveryPhoneHandlers(ResetRole.ADMIN);
router.get("/account/recovery-phone", AdminCheck, adminRecoveryPhone.get);
router.post("/account/recovery-phone/send-code", AdminCheck, adminRecoveryPhone.sendCode);
router.post("/account/recovery-phone/verify", AdminCheck, adminRecoveryPhone.verify);
router.get("/dashboard/branches", AdminCheck, GetAllBranches);
router.post("/dashboard/branches/create", AdminCheck, CreateBranch);
router.put("/dashboard/branches/edit/:branchId", AdminCheck, EditBranch);
router.delete("/dashboard/branches/delete/:branchId", AdminCheck, DeleteBranch);

// Branch schedule configuration
router.get("/dashboard/branches/:branchPublicId/schedule", AdminCheck, getAdminBranchSchedule);
router.patch("/dashboard/branches/:branchPublicId/schedule", AdminCheck, upsertBranchSchedule);
router.patch("/dashboard/branches/:branchPublicId/grace", AdminCheck, updateBranchGrace);

// Branch Manager CRUD (multiple managers per branch)
router.get("/dashboard/branches/:branchId/managers", AdminCheck, GetBranchManagers);
router.post("/dashboard/branches/:branchId/managers", AdminCheck, CreateBranchManager);
router.put("/dashboard/branches/:branchId/managers/:managerId", AdminCheck, UpdateBranchManager);
router.patch("/dashboard/branches/:branchId/managers/:managerId/status", AdminCheck, SetBranchManagerStatus);
router.get("/dashboard/reports/revenue", AdminCheck, GetBranchRevenue);
router.get("/dashboard/reports/revenue-trends", AdminCheck, GetRevenueTrends);
router.get(
  "/dashboard/reports/revenue-by-category",
  AdminCheck,
  GetRevenueByCategory,
);
router.get("/dashboard/reports/kpi-summary", AdminCheck, GetKPISummary);
router.get(
  "/dashboard/reports/payment-methods",
  AdminCheck,
  GetPaymentMethodBreakdown,
);
router.get("/dashboard/reports/global-kpi", AdminCheck, getGlobalKpiStats);

// New Reports System Routes (All 8 Reports)
router.get("/dashboard/reports/daily-summary", AdminCheck, GetDailySummary);
router.get("/dashboard/reports/sales", AdminCheck, GetSalesReport);
router.get("/dashboard/reports/vehicles", AdminCheck, GetVehicleReportList);
router.get(
  "/dashboard/reports/vehicle-history/:vehicleId",
  AdminCheck,
  GetVehicleHistory,
);
router.get(
  "/dashboard/reports/vehicle-availability",
  AdminCheck,
  GetVehicleAvailability,
);
router.get(
  "/dashboard/reports/insurance-permit-expiry",
  AdminCheck,
  GetInsurancePermitExpiry,
);
router.get("/dashboard/reports/collection", AdminCheck, GetCollectionReport);
router.get(
  "/dashboard/reports/fleet-executive",
  AdminCheck,
  GetFleetExecutiveReport,
);
router.get("/dashboard/reports/gst", AdminCheck, GetGSTReport);
router.get("/dashboard/reports/invoices", AdminCheck, GetInvoiceReport);
router.get("/dashboard/reports/receipts", AdminCheck, GetReceiptReport);
router.get("/dashboard/reports/customers", AdminCheck, GetCustomerReport);

// rpt-core: shared report framework + Dashboard Home
router.get("/dashboard/reports/filter-options", AdminCheck, GetReportFilterOptions);
router.get("/dashboard/reports/home", AdminCheck, GetDashboardHome);

// rpt-finance: Admin Reports 2.1–2.5 (JSON, or CSV with export=csv)
router.get("/dashboard/reports/finance/revenue", AdminCheck, GetFinanceRevenue);
router.get("/dashboard/reports/finance/collections", AdminCheck, GetFinanceCollections);
router.get("/dashboard/reports/finance/dues", AdminCheck, GetFinanceDues);
router.get("/dashboard/reports/finance/deposits", AdminCheck, GetFinanceDeposits);
router.get("/dashboard/reports/finance/discounts-refunds", AdminCheck, GetFinanceDiscountsRefunds);
// Waived & discounted charges (Nov 30 2026): where money is forgiven, who gave it and why
router.get("/dashboard/reports/finance/waivers", AdminCheck, GetWaiversReport);

// rpt-fleet: Admin Reports 4.1–4.4, 5.1, 5.2, 6.1 (JSON, or CSV with export=csv) + vehicle expenses
router.get("/dashboard/reports/fleet/utilization", AdminCheck, GetFleetUtilization);
router.get("/dashboard/reports/fleet/idle", AdminCheck, GetFleetIdle);
router.get("/dashboard/reports/fleet/profitability", AdminCheck, GetFleetProfitability);
router.get("/dashboard/reports/fleet/km", AdminCheck, GetFleetKm);
router.get("/dashboard/reports/fleet/damage", AdminCheck, GetFleetDamage);
router.get("/dashboard/reports/fleet/downtime", AdminCheck, GetFleetDowntime);
router.get("/dashboard/reports/fleet/document-expiry", AdminCheck, GetFleetDocumentExpiry);
router.get("/dashboard/fleet/expenses", AdminCheck, ListVehicleExpenses);
router.post("/dashboard/fleet/expenses", AdminCheck, CreateVehicleExpense);
router.patch("/dashboard/fleet/expenses/:publicId", AdminCheck, UpdateVehicleExpense);
router.delete("/dashboard/fleet/expenses/:publicId", AdminCheck, DeleteVehicleExpense);

// rpt-bookings: Admin Reports 3.1–3.5, 7.1, 7.2, 8.1, 8.2 (JSON, or CSV with export=csv)
router.get("/dashboard/reports/booking-summary", AdminCheck, GetBookingSummaryReport);
router.get("/dashboard/reports/cancellations", AdminCheck, GetCancellationsReport);
router.get("/dashboard/reports/booking-source", AdminCheck, GetBookingSourceReport);
router.get("/dashboard/reports/duration-lead-time", AdminCheck, GetDurationLeadTimeReport);
router.get("/dashboard/reports/extensions-late-returns", AdminCheck, GetExtensionsLateReport);
router.get("/dashboard/reports/customer-summary", AdminCheck, GetCustomerSummaryReport);
router.get("/dashboard/reports/customer-ltv", AdminCheck, GetCustomerLtvReport);
router.get("/dashboard/reports/branch-comparison", AdminCheck, GetBranchComparisonReport);
router.get("/dashboard/reports/staff-activity", AdminCheck, GetStaffActivityReport);

router.get("/dashboard/categories", AdminCheck, GetAllCategories);
router.get("/dashboard/vehicles", AdminCheck, GetAllVehicles);
router.patch("/dashboard/vehicles/:publicId/use-cases", AdminCheck, UpdateVehicleUseCases);

// Festival pricing for any branch (?branchId= / body.branchId)
router.get("/pricing/special-rules", AdminCheck, AdminListSpecialRules);
router.get("/pricing/special-rules/options", AdminCheck, AdminGetSpecialRuleOptions);
router.post("/pricing/special-rules/preview", AdminCheck, AdminPreviewSpecialRule);
router.post("/pricing/special-rules", AdminCheck, AdminCreateSpecialRule);
router.patch("/pricing/special-rules/:publicId", AdminCheck, AdminUpdateSpecialRule);
router.delete("/pricing/special-rules/:publicId", AdminCheck, AdminDeleteSpecialRule);
// Booking locks for any branch
router.get("/booking-locks", AdminCheck, AdminListBookingLocks);
router.get("/booking-locks/options", AdminCheck, AdminGetBookingLockOptions);
router.post("/booking-locks/preview", AdminCheck, AdminPreviewBookingLock);
router.post("/booking-locks", AdminCheck, AdminCreateBookingLock);
router.post("/booking-locks/:publicId/cancel", AdminCheck, AdminCancelBookingLock);

// Refund to the customer on any booking of any branch (same rules as the branch manager's)
router.get("/bookings/:publicId/refund-to-customer", AdminCheck, AdminGetCustomerRefundOptions);
router.post("/bookings/:publicId/refund-to-customer", AdminCheck, AdminRecordCustomerRefund);
// Oct 25 2026: photo of the refund's payment-success screen (required for UPI / bank transfer)
router.post(
  "/bookings/:publicId/refund-proof",
  AdminCheck,
  handleImageUpload("file", { maxBytes: PAYMENT_PROOF_MAX_BYTES }),
  AdminUploadRefundProof,
);
// Void a payment (reverse a wrong entry) on any branch's booking
router.get("/bookings/:publicId/payments", AdminCheck, AdminListBookingPayments);
router.post("/payments/:transactionPublicId/void", AdminCheck, AdminVoidPayment);

// Feature Flags
router.use("/feature-flags", featureFlagRouter);

// Audit Logs
router.use("/audit", auditRouter);

// Staff Activity Logs
router.use("/staff-activity", staffActivityRouter);

// Cross-branch user staffing overview & transfer
router.use("/dashboard/user-transfer", userTransferRouter);
// Vehicle transfer between branches + history (Nov 14 2026)
router.use("/dashboard/vehicle-transfer", vehicleTransferRouter);

// Discount Rules
router.use("/discount-rules", discountRouter);

// Payment Config (admin)
router.use("/payment", paymentRouter);

// WhatsApp Support Config
router.use("/whatsapp-config", whatsappConfigRouter);

export default router;
