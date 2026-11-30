/**
 * Waived & discounted charges report (client, Nov 30 2026). Read-only.
 *   GET /admin/dashboard/reports/finance/waivers          ADMIN (AdminCheck), any branch
 *   GET /branchManager/reports/waivers                     BRANCH_MANAGER (ManagerCheck), own branch only
 * Filters: the shared report filters (date range in IST, branch, category, vehicle).
 * export=csv → rows as CSV; export=xlsx → Excel workbook (rows + totals sheets).
 * Rules and sources of truth: services/reporting/finance/waivers.ts.
 */
import type { Request, Response } from "express";
import ExcelJS from "exceljs";
import { prisma } from "@repo/database/client";
import {
  csvIstDateTime,
  handleReportError,
  parseReportFilters,
  streamCsv,
  type CsvColumn,
  type ReportFilters,
} from "../../utils/reporting/index.js";
import { buildWaiversReport } from "../../services/reporting/finance/waivers.js";
import type { WaiverRow, WaiverSummary } from "../../services/reporting/finance/waivers-rules.js";

const WAIVER_COLUMNS: CsvColumn<WaiverRow>[] = [
  { header: "Date (IST)", value: (r) => r.at, type: "datetime" },
  { header: "Branch", value: (r) => r.branchName },
  { header: "Booking ID", value: (r) => r.bookingPublicId },
  { header: "Customer", value: (r) => r.customerName },
  { header: "Phone", value: (r) => r.customerPhone },
  { header: "Vehicle", value: (r) => r.vehicleRegNo ?? "" },
  { header: "Type", value: (r) => r.typeLabel },
  { header: "Amount", value: (r) => (r.amount == null ? "Not tracked" : r.amount), type: "text" },
  { header: "GST part", value: (r) => r.gst, type: "money" },
  { header: "Reason", value: (r) => r.reason ?? "" },
  { header: "Given by", value: (r) => r.givenBy },
  { header: "Approved by", value: (r) => r.approvedBy ?? "" },
  { header: "Recorded in", value: (r) => r.source },
];

function paging(req: Request) {
  const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(String(req.query.pageSize ?? "50"), 10) || 50));
  return { page, pageSize };
}

/** The `export` param: csv / xlsx (xlsx is not part of the shared filter contract). */
function exportFormat(query: Record<string, unknown>): { format: "csv" | "xlsx" | null; rest: Record<string, unknown> } {
  const raw = String(Array.isArray(query.export) ? query.export[0] : (query.export ?? "")).toLowerCase();
  const { export: _ignored, ...rest } = query;
  return { format: raw === "csv" ? "csv" : raw === "xlsx" ? "xlsx" : null, rest };
}

async function sendXlsx(res: Response, f: ReportFilters, rows: WaiverRow[], s: WaiverSummary) {
  const wb = new ExcelJS.Workbook();
  wb.created = new Date();
  const sheet = wb.addWorksheet("Waivers & discounts");
  sheet.columns = WAIVER_COLUMNS.map((c) => ({ header: c.header, key: c.header, width: c.header === "Reason" ? 40 : 18 }));
  for (const r of rows) {
    sheet.addRow({
      "Date (IST)": csvIstDateTime(r.at),
      Branch: r.branchName,
      "Booking ID": r.bookingPublicId,
      Customer: r.customerName,
      Phone: r.customerPhone,
      Vehicle: r.vehicleRegNo ?? "",
      Type: r.typeLabel,
      Amount: r.amount == null ? "Not tracked" : r.amount,
      "GST part": r.gst ?? "",
      Reason: r.reason ?? "",
      "Given by": r.givenBy,
      "Approved by": r.approvedBy ?? "",
      "Recorded in": r.source,
    });
  }
  sheet.addRow({ "Date (IST)": "Total", Amount: s.total });
  sheet.getRow(1).font = { bold: true };

  const group = (name: string, header: string, list: Array<{ label: string; count: number; amount: number; notTracked: number }>) => {
    const ws = wb.addWorksheet(name);
    ws.columns = [
      { header, key: "label", width: 32 },
      { header: "Count", key: "count", width: 10 },
      { header: "Amount", key: "amount", width: 14 },
      { header: "Amount not tracked (rows)", key: "notTracked", width: 24 },
    ];
    for (const g of list) ws.addRow(g);
    ws.getRow(1).font = { bold: true };
  };
  group("By type", "Type", s.byType);
  group("By staff", "Given by", s.byStaff);
  const wc = wb.addWorksheet("Top customers");
  wc.columns = [
    { header: "Customer", key: "label", width: 28 },
    { header: "Phone", key: "phone", width: 16 },
    { header: "Bookings", key: "bookings", width: 10 },
    { header: "Count", key: "count", width: 10 },
    { header: "Amount", key: "amount", width: 14 },
  ];
  for (const c of s.byCustomer) wc.addRow(c);
  wc.getRow(1).font = { bold: true };

  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  res.setHeader("Content-Disposition", `attachment; filename="waivers_${f.from}_to_${f.to}.xlsx"`);
  res.setHeader("Cache-Control", "no-store");
  await wb.xlsx.write(res);
  res.end();
}

async function respond(req: Request, res: Response, f: ReportFilters, format: "csv" | "xlsx" | null) {
  const report = await buildWaiversReport(f, { topCustomers: 10 });
  if (format === "csv") {
    return streamCsv(res, {
      filename: `waivers_${f.from}_to_${f.to}`,
      columns: WAIVER_COLUMNS,
      rows: report.rows,
      summaryRows: [{ "Date (IST)": "Total", Amount: String(report.summary.total) }],
    });
  }
  if (format === "xlsx") return sendXlsx(res, f, report.rows, report.summary);
  const p = paging(req);
  const totalPages = Math.max(1, Math.ceil(report.rows.length / p.pageSize));
  return res.json({
    data: {
      meta: { from: f.from, to: f.to, preset: f.preset, branchId: f.branchPublicId, generatedAt: new Date().toISOString() },
      summary: report.summary,
      rows: report.rows.slice((p.page - 1) * p.pageSize, p.page * p.pageSize),
      pagination: { page: p.page, pageSize: p.pageSize, totalRows: report.rows.length, totalPages },
    },
  });
}

export const GetWaiversReport = async (req: Request, res: Response) => {
  try {
    const { format, rest } = exportFormat(req.query as Record<string, unknown>);
    const f = parseReportFilters(rest);
    await respond(req, res, f, format);
  } catch (err) {
    handleReportError(res, err, "waived & discounted charges");
  }
};

/** Branch manager: the same report, always scoped to their own branch (req.branch_Id). */
export const GetManagerWaiversReport = async (req: Request, res: Response) => {
  try {
    const branchId = (req as Request & { branch_Id?: number }).branch_Id;
    const branch = branchId ? await prisma.branch.findUnique({ where: { id: branchId }, select: { publicId: true } }) : null;
    if (!branch) return res.status(403).json({ message: "No branch assigned" });
    const { format, rest } = exportFormat(req.query as Record<string, unknown>);
    const f = parseReportFilters({ ...rest, branchId: branch.publicId, branch: undefined });
    await respond(req, res, f, format);
  } catch (err) {
    handleReportError(res, err, "waived & discounted charges");
  }
};
