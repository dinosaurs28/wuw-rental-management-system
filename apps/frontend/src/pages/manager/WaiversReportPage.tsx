/**
 * Branch manager: Waived & discounted charges (Nov 30 2026) for their own branch.
 * GET /branchManager/reports/waivers — the branch is always the manager's (server side).
 * Plain IST date range here (the admin filter bar loads admin-only filter options).
 */
import { useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { ManagerLayout } from "@/components/manager/ManagerLayout";
import { istToday } from "@/components/admin/reports/framework";
import { WAIVER_NOTES, WaiversExportButtons, WaiversReportBody } from "@/components/admin/reports/waivers/WaiversReportBody";

const ENDPOINT = "/branchManager/reports/waivers";
const YMD = /^\d{4}-\d{2}-\d{2}$/;

export function ManagerWaiversReportPage() {
  const [search, setSearch] = useSearchParams();
  const today = istToday();
  const from = YMD.test(search.get("from") ?? "") ? search.get("from")! : `${today.slice(0, 8)}01`;
  const to = YMD.test(search.get("to") ?? "") ? search.get("to")! : today;
  const params = useMemo(() => ({ preset: "custom", from, to }), [from, to]);
  const set = (k: "from" | "to", v: string) => {
    if (!YMD.test(v)) return;
    setSearch(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set(k, v);
        return next;
      },
      { replace: true },
    );
  };

  return (
    <ManagerLayout>
      <div className="mx-auto max-w-[1440px] space-y-5 px-4 pb-12 pt-8 md:px-6">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
          <div>
            <Breadcrumb className="mb-2">
              <BreadcrumbList>
                <BreadcrumbItem>
                  <BreadcrumbLink href="/manager/dashboard">Dashboard</BreadcrumbLink>
                </BreadcrumbItem>
                <BreadcrumbSeparator />
                <BreadcrumbItem>
                  <BreadcrumbPage>Waivers & Discounts</BreadcrumbPage>
                </BreadcrumbItem>
              </BreadcrumbList>
            </Breadcrumb>
            <h1 className="text-2xl font-bold tracking-tight text-neutral-900 md:text-3xl">Waived & Discounted Charges</h1>
            <p className="mt-1 text-sm text-neutral-500">Money forgiven at your branch — who gave it, to whom and why.</p>
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="text-xs text-neutral-600">
              From
              <input type="date" className="mt-1 block h-9 rounded-md border border-neutral-300 px-2 text-sm" value={from} max={to} onChange={(e) => set("from", e.target.value)} />
            </label>
            <label className="text-xs text-neutral-600">
              To
              <input type="date" className="mt-1 block h-9 rounded-md border border-neutral-300 px-2 text-sm" value={to} min={from} max={today} onChange={(e) => set("to", e.target.value)} />
            </label>
            <WaiversExportButtons endpoint={ENDPOINT} params={params} />
          </div>
        </div>
        <WaiversReportBody endpoint={ENDPOINT} params={params} showBranch={false} />
        <ul className="list-disc space-y-1 pl-5 text-xs text-neutral-500">
          {WAIVER_NOTES.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      </div>
    </ManagerLayout>
  );
}

export default ManagerWaiversReportPage;
