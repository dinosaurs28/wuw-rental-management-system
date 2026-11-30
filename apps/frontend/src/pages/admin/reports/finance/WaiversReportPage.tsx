import { ReportFilterBar, ReportLayout, useReportFilters } from "@/components/admin/reports/framework";
import { WAIVER_NOTES, WaiversExportButtons, WaiversReportBody } from "@/components/admin/reports/waivers/WaiversReportBody";
import { FINANCE_API } from "./financeShared";

const ENDPOINT = `${FINANCE_API}/waivers`;

/** 2.6 Waived & discounted charges (Nov 30 2026): where money is forgiven, by whom and why. */
export function WaiversReportPage() {
  const { filters, setFilters, params } = useReportFilters();
  return (
    <ReportLayout
      title="Waived & Discounted Charges"
      section="2.6"
      description="Late fees waived, drop and pickup discounts and other money forgiven by staff — who gave it, to whom and why."
      filters={<ReportFilterBar value={filters} onChange={setFilters} />}
      actions={<WaiversExportButtons endpoint={ENDPOINT} params={params} />}
      notes={WAIVER_NOTES}
    >
      <WaiversReportBody endpoint={ENDPOINT} params={params} />
    </ReportLayout>
  );
}

export default WaiversReportPage;
