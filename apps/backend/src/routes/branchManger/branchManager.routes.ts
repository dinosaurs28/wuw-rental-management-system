import { Router } from "express";
import { GetVehicleRentHistory } from "../../controller/branchManager/vehicle-rent-history.controller.js";
import { GetBranchVehicleTransfers, TransferBranchVehicle } from "../../controller/branchManager/vehicle-transfer.controller.js";
import { Login } from "../../controller/branchManager/login.controller.js";
import { ManagerCheck } from "../../middlewares/managerCheck.middlewares.js";
import {
  makeForgotPasswordController,
  resetPasswordController,
} from "../../services/passwordReset/passwordReset.controller.js";
import {
  makeForgotPasswordSmsController,
  makeResetPasswordSmsController,
} from "../../services/passwordReset/smsReset.controller.js";
import { makeRecoveryPhoneHandlers } from "../../services/passwordReset/recoveryPhone.controller.js";
import { Role as ResetRole } from "@repo/database/client";
import { GetRevenueStats } from "../../controller/branchManager/revenue.controller.js";
import { GetDashboardStats } from "../../controller/branchManager/dashboard.controller.js";
import {
  GetPeriodReport,
  GetPeriodBookings,
  ExportPeriodReport,
} from "../../controller/branchManager/period-report.controller.js";
import { GetManagerWaiversReport } from "../../controller/admin/waiversReport.controller.js";
import {
  GetFinancialsPayments,
  ExportFinancialsPayments,
  GetFinancialsOptions,
} from "../../controller/branchManager/financials.controller.js";
import {
  GetActiveBookings,
  GetPendingApprovals,
  GetOverdueReturns,
  CollectSafetyDeposit,
  CancelNoShow,
  CalculateFinalBilling,
  RefundDeposit,
  ConfirmPickupWithDeposit,
  ConfirmReturnByManager,
  GetManagerConfirmations,
  GetConfirmationDetails,
  GetBookingVehicleDetails,
  GetNoShowEligibleBookings,
  GetCancellationStats,
  GetCancellationHistory,
  TriggerNoShowAutoCancelManual,
} from "../../controller/branchManager/bookings.controller.js";
import {
  GetAvailableVehicles,
  SwapVehicle,
  GetSwapHistory,
  GetBookingSwapHistory,
} from "../../controller/branchManager/vehicle-swap.controller.js";
// Same handler as the Fleet route (branch-scoped by req.branch_Id)
import { PreviewSwapKm } from "../../controller/employee/vehicle-swap.controller.js";

import {
  GetDamageReports,
  CloseDamageReport,
  GetMinimalDamageReport,
  GetDamageReportList,
  CheckDamagePaymentStatus,
  UpdateDamageChargeType,
} from "../../controller/branchManager/damage.controller.js";
import {
  AddVehicle,
  EditVehicle,
  GetInsuranceExpiryReport,
  GetVehicleById,
  GetVehicles,
  DeleteVehicle,
  GetVehicleCategories,
} from "../../controller/branchManager/vehicle.controller.js";
import {
  GetBranchStaffActivity,
  GetBranchStaffActivityById,
} from "../../controller/branchManager/staffActivity.controller.js";
import {
  CreateEmployee,
  GetEmployee,
  SearchEmployee,
  UpdateEmployee,
  SetEmployeeStatus,
} from "../../controller/branchManager/employee.controller.js";
import {
  CreateDepositRule,
  GetDepositRules,
  UpdateDepositRule,
  DeleteDepositRule,
} from "../../controller/branchManager/deposit.controller.js";
import {
  GetDiscounts,
  CreateDiscount,
  UpdateDiscount,
  DeleteDiscount,
} from "../../controller/branchManager/pricing.controller.js";
import {
  GetGSTRule,
  CreateOrUpdateGSTRule,
} from "../../controller/branchManager/gst.controller.js";
import {
  GetCaptureConfigs,
  CreateCaptureConfig,
  UpdateCaptureConfig,
  DeleteCaptureConfig,
} from "../../controller/branchManager/captureConfig.controller.js";
import { upload, handleImageUpload, handleFileUpload } from "../../middlewares/upload.middleware.js";
import {
  UploadPickupImage,
  DeletePickupImage,
} from "../../controller/employee/pickupAction.controller.js";
import {
  GetBookingQrPhoto,
  UploadBookingQrPhoto,
} from "../../controller/employee/customer/qrPhoto.controller.js";
import { QR_PHOTO_MAX_BYTES } from "../../services/qr-photo/customer-qr-photo.service.js";
import discountRouter from "./discount.routes.js";
import paymentRouter from "./payment.routes.js";
import extensionRouter from "./extension.routes.js";
import ledgerRouter from "./ledger.routes.js";
import customersRouter from "./customers.routes.js";
import creditNoteRouter from "./creditNote.routes.js";
import offersRouter from "./offers.routes.js";
import { makeNotificationRouter } from "../notification/notification.routes.js";
import {
  GetBranchChargeConfig,
  UpsertBranchChargeConfig,
} from "../../controller/branchManager/charge-config.controller.js";
import {
  ListPendingOverrides,
  ApproveOverride,
  RejectOverride,
} from "../../controller/branchManager/charge-override.controller.js";
import {
  ListPendingSafetyDepositRequests,
  ApproveSafetyDepositRequest,
  RejectSafetyDepositRequest,
} from "../../controller/branchManager/safety-deposit-request.controller.js";
import { UpdateVehicleFastag } from "../../controller/branchManager/vehicle.controller.js";
import {
  getManagerBranchSchedule,
  upsertManagerBranchSchedule,
  updateManagerBranchGrace,
  getBookingRestrictionConfig,
  updateBookingRestrictionMode,
  getManagerWeekendDays,
  updateManagerWeekendDays,
} from "../../controller/branchManager/branchSchedule.controller.js";
import { UpdateBookingDlStatusByManager } from "../../controller/branchManager/dlStatus.controller.js";
import {
  GetRescheduleOptionsByManager,
  RescheduleBookingByManager,
  QuoteReschedulePeriodByManager,
} from "../../controller/branchManager/reschedule.controller.js";
import {
  GetManualCancelOptions,
  ManualCancelBooking,
} from "../../controller/branchManager/manual-cancel.controller.js";
import {
  GetCustomerRefundOptions,
  RecordCustomerRefund,
} from "../../controller/branchManager/customer-refund.controller.js";
import { ListBookingPayments, VoidPayment } from "../../controller/branchManager/payment-void.controller.js";
import {
  ListSpecialRules,
  GetSpecialRuleOptions,
  PreviewSpecialRule,
  CreateSpecialRule,
  UpdateSpecialRule,
  DeleteSpecialRule,
} from "../../controller/branchManager/special-pricing.controller.js";
import {
  ListBookingLocks,
  GetBookingLockOptions,
  PreviewBookingLock,
  CreateBookingLock,
  CancelBookingLock,
} from "../../controller/branchManager/booking-lock.controller.js";

const router: Router = Router();

router.post("/auth/login", Login);
router.post("/auth/forgot-password", makeForgotPasswordController("branchManager"));
router.post("/auth/reset-password", resetPasswordController);
// Branch Manager reset by SMS code, public, MANAGER accounts only.
router.post("/auth/sms/forgot-password", makeForgotPasswordSmsController([ResetRole.MANAGER]));
router.post("/auth/sms/reset-password", makeResetPasswordSmsController([ResetRole.MANAGER]));
// The manager's own recovery mobile number (where an SMS reset code goes).
const managerRecoveryPhone = makeRecoveryPhoneHandlers(ResetRole.MANAGER);
router.get("/account/recovery-phone", ManagerCheck, managerRecoveryPhone.get);
router.post("/account/recovery-phone/send-code", ManagerCheck, managerRecoveryPhone.sendCode);
router.post("/account/recovery-phone/verify", ManagerCheck, managerRecoveryPhone.verify);
router.get("/dashboard/branch/schedule", ManagerCheck, getManagerBranchSchedule);
router.patch("/dashboard/branch/schedule", ManagerCheck, upsertManagerBranchSchedule);
router.patch("/dashboard/branch/grace", ManagerCheck, updateManagerBranchGrace);
router.get("/dashboard/branch/booking-restriction", ManagerCheck, getBookingRestrictionConfig);
router.patch("/dashboard/branch/booking-restriction", ManagerCheck, updateBookingRestrictionMode);
// Weekend-wise pricing: the days the branch bills at the weekend rents
router.get("/dashboard/branch/weekend-days", ManagerCheck, getManagerWeekendDays);
router.patch("/dashboard/branch/weekend-days", ManagerCheck, updateManagerWeekendDays);
// Festival pricing: date-range percentage rules on the branch's rents
router.get("/pricing/special-rules", ManagerCheck, ListSpecialRules);
router.get("/pricing/special-rules/options", ManagerCheck, GetSpecialRuleOptions);
router.post("/pricing/special-rules/preview", ManagerCheck, PreviewSpecialRule);
router.post("/pricing/special-rules", ManagerCheck, CreateSpecialRule);
router.patch("/pricing/special-rules/:publicId", ManagerCheck, UpdateSpecialRule);
router.delete("/pricing/special-rules/:publicId", ManagerCheck, DeleteSpecialRule);
// Booking locks: stop new bookings for a date-time window (own branch)
router.get("/booking-locks", ManagerCheck, ListBookingLocks);
router.get("/booking-locks/options", ManagerCheck, GetBookingLockOptions);
router.post("/booking-locks/preview", ManagerCheck, PreviewBookingLock);
router.post("/booking-locks", ManagerCheck, CreateBookingLock);
router.post("/booking-locks/:publicId/cancel", ManagerCheck, CancelBookingLock);
router.get("/dashboard/stats", ManagerCheck, GetDashboardStats);
router.get("/dashboard/revenue", ManagerCheck, GetRevenueStats);
// Period tab (#14): own-branch report for an IST date range.
router.get("/reports/period", ManagerCheck, GetPeriodReport);
router.get("/reports/period/bookings", ManagerCheck, GetPeriodBookings);
router.get("/reports/period/export", ManagerCheck, ExportPeriodReport);
// Waived & discounted charges (Nov 30 2026), own branch
router.get("/reports/waivers", ManagerCheck, GetManagerWaiversReport);
// Financials tab → "Financials" sub-tab (Oct 2026): view-only payments of the own branch
router.get("/financials/payments", ManagerCheck, GetFinancialsPayments);
router.get("/financials/payments/export", ManagerCheck, ExportFinancialsPayments);
router.get("/financials/options", ManagerCheck, GetFinancialsOptions);
router.get("/dashboard/bookings/active", ManagerCheck, GetActiveBookings);
router.get("/dashboard/bookings/pending", ManagerCheck, GetPendingApprovals);
router.get("/dashboard/bookings/overdue", ManagerCheck, GetOverdueReturns);
router.get("/dashboard/bookings/no-show-eligible", ManagerCheck, GetNoShowEligibleBookings);
router.get("/dashboard/cancellations/stats", ManagerCheck, GetCancellationStats);
router.get("/dashboard/cancellations", ManagerCheck, GetCancellationHistory);
router.post("/dashboard/cancellations/trigger-cron", ManagerCheck, TriggerNoShowAutoCancelManual);
router.get(
  "/dashboard/bookings/manager-confirmations",
  ManagerCheck,
  GetManagerConfirmations,
);
router.get(
  "/dashboard/bookings/:bookingId/confirmation-details",
  ManagerCheck,
  GetConfirmationDetails,
);
router.post(
  "/dashboard/bookings/:bookingId/safety-deposit",
  ManagerCheck,
  CollectSafetyDeposit,
);
router.post(
  "/dashboard/bookings/:bookingId/manager-confirm-pickup",
  ManagerCheck,
  ConfirmPickupWithDeposit,
);
router.post(
  "/dashboard/bookings/:bookingId/manager-confirm-return",
  ManagerCheck,
  ConfirmReturnByManager,
);
router.post(
  "/dashboard/bookings/:bookingId/cancel-no-show",
  ManagerCheck,
  CancelNoShow,
);
router.post(
  "/dashboard/bookings/:bookingId/final-billing",
  ManagerCheck,
  CalculateFinalBilling,
);
router.post(
  "/dashboard/bookings/:bookingId/refund-deposit",
  ManagerCheck,
  RefundDeposit,
);
router.get(
  "/dashboard/bookings/:bookingId/vehicle-details",
  ManagerCheck,
  GetBookingVehicleDetails,
);
router.get(
  "/dashboard/bookings/:bookingId/available-vehicles",
  ManagerCheck,
  GetAvailableVehicles,
);
router.post(
  "/dashboard/bookings/:bookingId/swap-vehicle",
  ManagerCheck,
  SwapVehicle,
);
router.get(
  "/dashboard/bookings/:bookingId/swap-history",
  ManagerCheck,
  GetBookingSwapHistory,
);
// The returning car's km at a mid-rental swap (live preview by the drop's rule)
router.get(
  "/dashboard/bookings/:bookingId/swap-km-preview",
  ManagerCheck,
  PreviewSwapKm,
);
// Photos of the replacement at a mid-rental swap — the Fleet pickup photo
// upload (pickup/ keys), so the swap attaches them like the Fleet screens do
router.post(
  "/dashboard/swap-photos/upload",
  ManagerCheck,
  handleFileUpload("file"),
  UploadPickupImage,
);
router.delete("/dashboard/swap-photos/:publicId", ManagerCheck, DeletePickupImage);
// Customer QR code photo (#4) — booking-level view/replace for the branch.
router.get("/dashboard/bookings/:bookingId/qr-photo", ManagerCheck, GetBookingQrPhoto);
router.post(
  "/dashboard/bookings/:bookingId/qr-photo",
  ManagerCheck,
  handleImageUpload("file", { maxBytes: QR_PHOTO_MAX_BYTES }),
  UploadBookingQrPhoto,
);
router.get("/dashboard/swap-history", ManagerCheck, GetSwapHistory);
router.get("/dashboard/damage-reports", ManagerCheck, GetDamageReports);
router.get("/damage-reports", ManagerCheck, GetDamageReportList);
router.get(
  "/damage-reports/:damageReportId",
  ManagerCheck,
  GetMinimalDamageReport,
);
router.patch(
  "/damage-reports/:damageReportId/charge-type",
  ManagerCheck,
  UpdateDamageChargeType,
);
router.patch(
  "/damage-reports/:damageReportId/close",
  ManagerCheck,
  CloseDamageReport,
);
router.get(
  "/payment/status/:transactionId",
  ManagerCheck,
  CheckDamagePaymentStatus,
);
router.get("/dashboard/vehicles", ManagerCheck, GetVehicles);
router.post(
  "/dashboard/vehicle/add",
  ManagerCheck,
  upload.array("images", 5),
  AddVehicle,
);
router.put(
  "/dashboard/vehicle/edit/:vehicleId",
  ManagerCheck,
  upload.array("images", 5),
  EditVehicle,
);
router.get("/dashboard/vehicle/:vehicleId", ManagerCheck, GetVehicleById);
// The vehicle's rent history with the Fleet pickup / drop notes (Oct 20 2026)
router.get("/dashboard/vehicle/:vehicleId/rent-history", ManagerCheck, GetVehicleRentHistory);
// Transfer the vehicle to another branch + its transfer history (Nov 14 2026)
router.post("/dashboard/vehicle/:vehicleId/transfer", ManagerCheck, TransferBranchVehicle);
router.get("/dashboard/vehicle/:vehicleId/transfers", ManagerCheck, GetBranchVehicleTransfers);
router.delete("/dashboard/vehicle/:vehicleId", ManagerCheck, DeleteVehicle);
router.get("/dashboard/categories", ManagerCheck, GetVehicleCategories);
// Staff activity routes
router.get("/dashboard/staff/activity", ManagerCheck, GetBranchStaffActivity);
router.get("/dashboard/staff/activity/:publicId", ManagerCheck, GetBranchStaffActivityById);
router.get(
  "/dashboard/reports/insurance-expiry",
  ManagerCheck,
  GetInsuranceExpiryReport,
);
router.get("/dashboard/employees", ManagerCheck, SearchEmployee);
router.get("/dashboard/employees/:employeeId", ManagerCheck, GetEmployee);
router.post("/dashboard/employees", ManagerCheck, CreateEmployee);
router.put("/dashboard/employees/:employeeId", ManagerCheck, UpdateEmployee);
router.patch("/dashboard/employees/:employeeId/status", ManagerCheck, SetEmployeeStatus);
router.get("/dashboard/deposit-rules", ManagerCheck, GetDepositRules);
router.post("/dashboard/deposit-rules", ManagerCheck, CreateDepositRule);
router.put("/dashboard/deposit-rules/:id", ManagerCheck, UpdateDepositRule);
router.delete("/dashboard/deposit-rules/:id", ManagerCheck, DeleteDepositRule);

router.get("/dashboard/pricing", ManagerCheck, GetDiscounts);
router.post("/dashboard/pricing", ManagerCheck, CreateDiscount);
router.put("/dashboard/pricing/:id", ManagerCheck, UpdateDiscount);
router.delete("/dashboard/pricing/:id", ManagerCheck, DeleteDiscount);

router.get("/gst", ManagerCheck, GetGSTRule);
router.post("/gst", ManagerCheck, CreateOrUpdateGSTRule);

router.get("/capture-configs", ManagerCheck, GetCaptureConfigs);
router.post("/capture-configs", ManagerCheck, CreateCaptureConfig);
router.put("/capture-configs/:publicId", ManagerCheck, UpdateCaptureConfig);
router.delete("/capture-configs/:publicId", ManagerCheck, DeleteCaptureConfig);

// Discount System
router.use("/discount", discountRouter);

// Payment & Cash Management
router.use("/payment", paymentRouter);

// Rental Extensions
router.use("/extensions", extensionRouter);

// ── Charge Engine ─────────────────────────────────────────────────────────────

// Branch charge configuration
router.get("/charge-config", ManagerCheck, GetBranchChargeConfig);
router.put("/charge-config", ManagerCheck, UpsertBranchChargeConfig);

// Employee charge override approval queue
router.get("/charge-overrides/pending", ManagerCheck, ListPendingOverrides);
router.post("/charge-overrides/:publicId/approve", ManagerCheck, ApproveOverride);
router.post("/charge-overrides/:publicId/reject", ManagerCheck, RejectOverride);

// Safety deposit request approval queue
router.get("/safety-deposit-requests", ManagerCheck, ListPendingSafetyDepositRequests);
router.post("/safety-deposit-requests/:publicId/approve", ManagerCheck, ApproveSafetyDepositRequest);
router.post("/safety-deposit-requests/:publicId/reject", ManagerCheck, RejectSafetyDepositRequest);

// Vehicle FASTag configuration
router.patch("/vehicles/:vehicleId/fastag", ManagerCheck, UpdateVehicleFastag);

// Original driving licence status (#3) — any booking at the branch, any status
router.patch("/bookings/:publicId/dl-status", ManagerCheck, UpdateBookingDlStatusByManager);
// Reschedule a confirmed booking (not picked up): new pickup, return shifted the same, price unchanged
router.get("/bookings/:publicId/reschedule", ManagerCheck, GetRescheduleOptionsByManager);
router.post("/bookings/:publicId/reschedule", ManagerCheck, RescheduleBookingByManager);
router.post("/bookings/:publicId/reschedule/quote", ManagerCheck, QuoteReschedulePeriodByManager);
// Cancel an upcoming or active rent by hand (Fleet tab): status CANCELLED, record kept, optional refund
router.get("/bookings/:publicId/cancel", ManagerCheck, GetManualCancelOptions);
router.post("/bookings/:publicId/cancel", ManagerCheck, ManualCancelBooking);
// Refund to the customer on any booking, any status, any amount (cash / UPI / bank, paid out now)
router.get("/bookings/:publicId/refund-to-customer", ManagerCheck, GetCustomerRefundOptions);
router.post("/bookings/:publicId/refund-to-customer", ManagerCheck, RecordCustomerRefund);
// Void a payment (reverse a wrong entry): the booking's payment history + void one CONFIRMED manual entry
router.get("/bookings/:publicId/payments", ManagerCheck, ListBookingPayments);
router.post("/payments/:transactionPublicId/void", ManagerCheck, VoidPayment);

// ── Customer Credit Ledger ────────────────────────────────────────────────────
router.use("/ledger", ledgerRouter);

// ── Customers tab (#13) — every customer, rents, pending credit, blacklist ────
router.use("/customers", customersRouter);

// ── Credit Notes ──────────────────────────────────────────────────────────────
router.use("/credit-notes", creditNoteRouter);

// ── Notifications (bell) ──────────────────────────────────────────────────────
router.use("/notifications", makeNotificationRouter(ManagerCheck));

// ── Offers & banners (#15) — hero-slider posters ─────────────────────────────
router.use("/offers", offersRouter);

export default router;
