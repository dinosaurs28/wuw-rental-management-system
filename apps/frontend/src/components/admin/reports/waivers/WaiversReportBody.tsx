/**
 * Waived & discounted charges (Nov 30 2026) — the report body shared by the
 * admin page (any branch) and the branch manager page (own branch). Data comes
 * from GET {endpoint} with the shared report filter params; CSV / Excel exports
 * hit the same endpoint with export=csv / export=xlsx.
 */
import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Download, Loader2 } from "lucide-react";
import { toast } from "sonner";
import apiClient from "@/lib/axios";
import { Button } from "@/components/ui/button";
import { MetricCard, formatNumber, istToday } from "@/components/admin/reports/framework";
import {
  LoadState,
  Pager,
  RowTable,
  Section,
  istDateTime,
  money,
  usePage,
  type Pagination,
} from "@/pages/admin/reports/finance/financeShared";

export interface WaiverRow {
  key: string;
  at: string;
  branchName: string;
  bookingPublicId: string;
  customerName: string;
  customerPhone: string;
  vehicleRegNo: string | null;
  type: string;
  typeLabel: string;
  amount: number | null;
  gst: number | null;
  reason: string | null;
  givenBy: string;
  approvedBy: string | null;
  source: string;
}
interface Group {
  key: string;
  label: string;
  count: number;
  amount: number;
  notTracked: number;
}
interface CustomerGroup extends Group {
  phone: string;
  bookings: number;
}
export interface WaiversData {
  meta: { from: string; to: string };
  summary: {
    total: number;
    count: number;
    bookings: number;
    customers: number;
    notTracked: number;
    byType: Group[];
    byStaff: Group[];
    byCustomer: CustomerGroup[];
  };
  rows: WaiverRow[];
  pagination: Pagination;
}

export const WAIVER_NOTES = [
  "Lists money forgiven by staff: late fees waived at a drop, drop discounts, pickup discounts, manual (booking) discounts, charge overrides and goodwill refunds. Each row is dated when it took effect (IST) and filtered by the booking's branch.",
  "Only waivers in effect are counted: a drop bill recomputed several times counts once (its final state), and a waiver or discount removed later by an edit is not counted. A drop edit that changes a drop discount shows as its own row (negative when the discount was lowered).",
  "Amounts are what the customer didn't pay: drop and pickup discounts include the GST they took off (GST part shown); late fees and drop extras carry no GST.",
  "Who: late fee waivers and drop discounts show the staff member who gave them (from the audit log); edits show the editor; manual discounts show the issuer and, when the branch threshold required it, the approver.",
  "'Not tracked' amount: a late fee waived by a completed-drop edit whose bill difference didn't record the late charge. Not included: coupons and duration slabs (planned promotions, see Discounts & Refunds), extension discounts, and fuel shortfalls left uncharged (no amount is recorded for them).",
];

async function download(endpoint: string, params: Record<string, string>, format: "csv" | "xlsx", filename: string) {
  try {
    const res = await apiClient.get(endpoint, { params: { ...params, export: format }, responseType: "blob" });
    const blob = res.data instanceof Blob ? res.data : new Blob([res.data]);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${filename}-${istToday()}.${format}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  } catch (e: unknown) {
    let message = "Export failed";
    const data = (e as { response?: { data?: unknown } })?.response?.data;
    if (data instanceof Blob) {
      try {
        message = JSON.parse(await data.text()).message ?? message;
      } catch {
        /* keep default */
      }
    }
    toast.error(message);
  }
}

/** CSV + Excel export buttons for the waivers endpoint. */
export function WaiversExportButtons({ endpoint, params }: { endpoint: string; params: Record<string, string> }) {
  const [busy, setBusy] = useState<"csv" | "xlsx" | null>(null);
  const run = async (format: "csv" | "xlsx") => {
    setBusy(format);
    await download(endpoint, params, format, "waivers");
    setBusy(null);
  };
  return (
    <>
      <Button variant="outline" className="h-9" onClick={() => run("csv")} disabled={busy !== null} data-testid="waivers-export-csv">
        {busy === "csv" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
        Export CSV
      </Button>
      <Button variant="outline" className="h-9" onClick={() => run("xlsx")} disabled={busy !== null} data-testid="waivers-export-xlsx">
        {busy === "xlsx" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Download className="mr-2 h-4 w-4" />}
        Export Excel
      </Button>
    </>
  );
}

const amountCell = (v: number | null) => (v === null ? <span className="text-neutral-500">Not tracked</span> : money(v));

export function WaiversReportBody({ endpoint, params, showBranch = true }: { endpoint: string; params: Record<string, string>; showBranch?: boolean }) {
  const [page, setPage] = usePage(params);
  const q = useQuery({
    queryKey: ["waivers-report", endpoint, params, page],
    queryFn: async () => (await apiClient.get<{ data: WaiversData }>(endpoint, { params: { ...params, page } })).data.data,
    placeholderData: keepPreviousData,
    staleTime: 30_000,
  });
  const d = q.data;
  const s = d?.summary;
  const byType = (key: string) => s?.byType.find((g) => g.key === key)?.amount ?? 0;

  return (
    <>
      <LoadState isLoading={q.isLoading} error={q.error} />
      {d && s && (
        <>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
            <MetricCard testId="waivers-total" label="Total forgiven" value={s.total} format="money" hint={`${formatNumber(s.count)} entries · ${formatNumber(s.bookings)} bookings`} />
            <MetricCard label="Late fees waived" value={byType("LATE_FEE_WAIVED")} format="money" />
            <MetricCard label="Drop discounts" value={byType("DROP_DISCOUNT")} format="money" />
            <MetricCard label="Pickup discounts" value={byType("PICKUP_DISCOUNT")} format="money" />
            <MetricCard label="Customers" value={s.customers} />
            <MetricCard
              label="Amount not tracked"
              value={s.notTracked}
              hint={s.notTracked ? "entries without a recorded amount (not in the total)" : "every entry has its amount"}
              tone={s.notTracked ? "warning" : "default"}
            />
          </div>

          <div className="mt-6 grid gap-6 lg:grid-cols-3">
            <div>
              <h3 className="mb-2 text-sm font-semibold text-neutral-800">By type</h3>
              <RowTable
                testId="waivers-by-type"
                rows={s.byType}
                rowKey={(r) => r.key}
                columns={[
                  { header: "Type", cell: (r) => r.label },
                  { header: "Count", cell: (r) => r.count, align: "right" },
                  { header: "Amount", cell: (r) => money(r.amount), align: "right" },
                ]}
              />
            </div>
            <div>
              <h3 className="mb-2 text-sm font-semibold text-neutral-800">By staff member</h3>
              <RowTable
                testId="waivers-by-staff"
                rows={s.byStaff}
                rowKey={(r) => r.key}
                columns={[
                  { header: "Given by", cell: (r) => r.label },
                  { header: "Count", cell: (r) => r.count, align: "right" },
                  { header: "Amount", cell: (r) => money(r.amount), align: "right" },
                ]}
              />
            </div>
            <div>
              <h3 className="mb-2 text-sm font-semibold text-neutral-800">Top customers</h3>
              <RowTable
                testId="waivers-by-customer"
                rows={s.byCustomer}
                rowKey={(r) => r.key}
                columns={[
                  { header: "Customer", cell: (r) => <span>{r.label}<span className="ml-1 text-xs text-neutral-500">{r.phone}</span></span> },
                  { header: "Bookings", cell: (r) => r.bookings, align: "right" },
                  { header: "Amount", cell: (r) => money(r.amount), align: "right" },
                ]}
              />
            </div>
          </div>

          <Section title="Waivers and discounts">
            <RowTable
              testId="waivers-rows"
              rows={d.rows}
              rowKey={(r) => r.key}
              columns={[
                { header: "Date (IST)", cell: (r) => istDateTime(r.at) },
                ...(showBranch ? [{ header: "Branch", cell: (r: WaiverRow) => r.branchName }] : []),
                { header: "Booking", cell: (r) => r.bookingPublicId },
                { header: "Customer", cell: (r) => <span>{r.customerName}<span className="ml-1 text-xs text-neutral-500">{r.customerPhone}</span></span> },
                { header: "Vehicle", cell: (r) => r.vehicleRegNo ?? "—" },
                { header: "Type", cell: (r) => r.typeLabel },
                { header: "Reason", cell: (r) => r.reason ?? "Not recorded", className: "max-w-[260px] truncate" },
                { header: "Given by", cell: (r) => r.givenBy },
                { header: "Approved by", cell: (r) => r.approvedBy ?? "—" },
                { header: "Amount", cell: (r) => amountCell(r.amount), align: "right" },
                { header: "GST part", cell: (r) => (r.gst == null ? "—" : money(r.gst)), align: "right" },
              ]}
            />
            <Pager pagination={d.pagination} onPage={setPage} />
          </Section>
        </>
      )}
    </>
  );
}
