import { useState, useEffect, useMemo, type ReactNode } from "react";
import { format } from "date-fns";
import {
  CalendarIcon,
  Search,
  X,
  ArrowUpDown,
  Grid3X3,
  MapPin,
} from "lucide-react";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { TimeSelect } from "@/components/ui/TimeSelect";
import { cn } from "@/lib/utils";
import { BranchHoursBadge } from "@/components/booking/BranchHoursBadge";
import { ScheduleWarningBanner } from "@/components/booking/ScheduleWarningBanner";
import type { BranchScheduleConfig } from "@/services/branch.service";
import type { ScheduleVerdict } from "@/utils/branchScheduleValidator";
import type { VehicleUseCase } from "@/services/vehicle.service";
import { TRIP_TYPE_HINT, TripRecoveryNote, TripTypeChips } from "@/components/vehicles/UseCaseChips";
import { DurationPresetChips } from "@/components/booking/DurationPresetChips";
import {
  ExtraHoursSelect,
  PackageHints,
  PackageQuickChips,
  PackageSelect,
  formatPackageReturn,
} from "@/components/booking/PackagePicker";
import { ADVANCE_BOOKING_DAYS, bookingPickerLimits, MAX_RENTAL_DAYS } from "@/utils/bookingPickers";
import {
  MAX_EXTRA_HOURS,
  packageRangeState,
  returnForNewPickup,
  returnForPackage,
} from "@/utils/bookingPackages";
import { PlanToggle } from "@/components/booking/PlanToggle";
import { CUSTOMER_MONTHLY_LABEL, monthlyReturn } from "@/utils/customerMonthly";
import type { SearchPlan } from "@/store/search.store";

interface VehicleFiltersProps {
  branches: { publicId: string; name: string }[];
  branchesLoading: boolean;
  categories?: { publicId: string; name: string }[];
  categoriesLoading?: boolean;
  selectedBranch: string;
  pickupDate: Date | null;
  returnDate: Date | null;
  category: string;
  sortBy: string;
  searchQuery: string;
  onBranchChange: (branch: string) => void;
  onPickupDateChange: (date: Date | undefined) => void;
  onReturnDateChange: (date: Date | undefined) => void;
  onCategoryChange: (category: string) => void;
  onSortChange: (sort: string) => void;
  onSearchChange: (search: string) => void;
  onReset: () => void;
  showBranchSelector?: boolean; // Optional, defaults to true
  pickupTime?: string;
  returnTime?: string;
  onPickupTimeChange?: (time: string) => void;
  onReturnTimeChange?: (time: string) => void;
  schedule?: BranchScheduleConfig;
  scheduleVerdict?: ScheduleVerdict | null;
  /** Customer search: the required trip type (single choice); shown when onTripTypeChange is set. */
  tripType?: VehicleUseCase | null;
  onTripTypeChange?: (tripType: VehicleUseCase) => void;
  /** Fleet "Monthly rental" plan: 30–180 days, no 30-day length limit. */
  monthly?: boolean;
  /**
   * Package lengths instead of a free return picker (not on the monthly plan):
   * "customer" = 12 hours / 1–30 days only; "fleet" = the same plus 0–11 extra
   * hours. The return is computed and shown read-only.
   */
  packageMode?: "customer" | "fleet";
  /**
   * Customer Daily / Monthly switch (client TODO item 1), shown when
   * onCustomerPlanChange is set. MONTHLY: the return is pickup + 30 days,
   * shown read-only, and the package pickers are hidden.
   */
  customerPlan?: SearchPlan;
  onCustomerPlanChange?: (plan: SearchPlan) => void;
  /** Search box placeholder (default: make or model). */
  searchPlaceholder?: string;
  /** Shown before the search box, e.g. the walk-in "Model | Reg. no" toggle. */
  searchAddon?: ReactNode;
}

const SORT_OPTIONS = [
  { value: "default", label: "Default" },
  { value: "price_low_to_high", label: "Price: Low to High" },
  { value: "price_high_to_low", label: "Price: High to Low" },
];

export const VehicleFilters = ({
  branches,
  branchesLoading,
  categories = [],
  categoriesLoading = false,
  selectedBranch,
  pickupDate,
  returnDate,
  category,
  sortBy,
  searchQuery,
  onBranchChange,
  onPickupDateChange,
  onReturnDateChange,
  onCategoryChange,
  onSortChange,
  onSearchChange,
  onReset,
  showBranchSelector = true, // Default to true for backward compatibility
  pickupTime,
  returnTime,
  onPickupTimeChange,
  onReturnTimeChange,
  schedule,
  scheduleVerdict,
  tripType = null,
  onTripTypeChange,
  monthly = false,
  packageMode,
  customerPlan = "STANDARD",
  onCustomerPlanChange,
  searchPlaceholder,
  searchAddon,
}: VehicleFiltersProps) => {
  const customerMonthly = customerPlan === "MONTHLY";
  // Local state for immediate input response
  const [localSearch, setLocalSearch] = useState(searchQuery);

  // Packages (12 hours / N days, + extra hours for Fleet): the return is computed
  const usePackages = !!packageMode && !monthly && !customerMonthly && !!onReturnDateChange && !!onReturnTimeChange;
  const packageInput = {
    schedule,
    pickupDate,
    pickupTime: pickupTime || "10:00",
    returnDate,
    returnTime: returnTime || "10:00",
    allowExtraHours: packageMode === "fleet",
  };
  const pkg = useMemo(
    () => packageRangeState(packageInput),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [schedule, pickupDate, pickupTime, returnDate, returnTime, packageMode],
  );
  const applyReturn = (ret: { returnDate: Date; returnTime: string } | null) => {
    if (!ret) return;
    onReturnDateChange(ret.returnDate);
    onReturnTimeChange?.(ret.returnTime);
  };
  // A range that isn't a bookable package snaps to one (old range, hours just loaded, a pickup change)
  const correctionKey =
    usePackages && pkg.correction
      ? `${pkg.correction.returnDate.getTime()}|${pkg.correction.returnTime}`
      : "";
  useEffect(() => {
    if (usePackages && pkg.correction) applyReturn(pkg.correction);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [correctionKey]);

  // The pickup moved: the return moves with it, keeping the package (+ extra hours)
  const handlePickupDate = (date: Date | undefined) => {
    onPickupDateChange(date);
    if (customerMonthly && date) applyReturn(monthlyReturn(date, pickupTime || "10:00"));
    if (usePackages && date) {
      applyReturn(returnForNewPickup(packageInput, { pickupDate: date, pickupTime: pickupTime || "10:00" }));
    }
  };
  const handlePickupTime = (time: string) => {
    onPickupTimeChange?.(time);
    if (customerMonthly && pickupDate) applyReturn(monthlyReturn(pickupDate, time));
    if (usePackages) applyReturn(returnForNewPickup(packageInput, { pickupDate, pickupTime: time }));
  };
  const choosePackage = (packageHours: number) =>
    applyReturn(
      returnForPackage(packageInput, { packageHours, extraHours: packageMode === "fleet" ? pkg.extraHours : 0 }),
    );
  const chooseExtraHours = (extraHours: number) => {
    if (!pkg.selected) return;
    applyReturn(
      returnForPackage(packageInput, {
        packageHours: pkg.selected.hours,
        extraHours: Math.min(extraHours, MAX_EXTRA_HOURS),
      }),
    );
  };

  // Office hours (#2) + booking window (#15: pickup ≤ 30 days ahead, ≤ 30 days long) for the pickers
  const limits = useMemo(
    () =>
      bookingPickerLimits({
        schedule,
        pickupDate,
        pickupTime: pickupTime || "10:00",
        returnDate,
        returnTime: returnTime || "10:00",
        monthly,
      }),
    [schedule, pickupDate, pickupTime, returnDate, returnTime, monthly],
  );

  // Sync local state when prop changes (e.g. reset)
  useEffect(() => {
    setLocalSearch(searchQuery);
  }, [searchQuery]);

  // Debounce calls to onSearchChange
  useEffect(() => {
    const timer = setTimeout(() => {
      if (localSearch !== searchQuery) {
        onSearchChange(localSearch);
      }
    }, 300);

    return () => clearTimeout(timer);
  }, [localSearch, onSearchChange, searchQuery]);

  const categoryOptions = [
    { value: "all", label: "All Categories" },
    ...categories.map((category) => ({
      value: category.publicId,
      label: category.name,
    })),
  ];

  return (
    <div className="bg-white rounded-[2rem] border border-zinc-200 shadow-2xl p-6 md:p-8 relative overflow-hidden">
      {/* Subtle Inner Glow */}
      <div className="absolute inset-0 bg-gradient-to-r from-white/[0.02] to-transparent pointer-events-none" />

      {/* Customer Daily / Monthly (client TODO item 1) */}
      {onCustomerPlanChange && (
        <div className="mb-6 relative z-10 flex flex-wrap items-center gap-3">
          <PlanToggle value={customerPlan} onChange={onCustomerPlanChange} />
          {customerMonthly && (
            <span className="text-xs font-medium text-zinc-500">A 30-day rental at each vehicle's monthly price</span>
          )}
        </div>
      )}

      {/* Main Filter Row */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-7 gap-6 relative z-10">
        {/* Branch Selector */}
        {showBranchSelector && (
          <div className="w-full">
            <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
              Branch
            </label>
            <Select
              value={selectedBranch}
              onValueChange={onBranchChange}
              disabled={branchesLoading}
            >
              <SelectTrigger className="h-14 w-full bg-white border-zinc-200 text-zinc-900 rounded-full hover:bg-zinc-100 hover:border-zinc-300 transition-all px-5">
                <div className="flex items-center gap-3 overflow-hidden">
                  <MapPin className="size-4 text-zinc-400 shrink-0" />
                  <SelectValue
                    placeholder={
                      branchesLoading ? "Loading..." : "Select branch"
                    }
                  />
                </div>
              </SelectTrigger>
              <SelectContent className="rounded-2xl border-zinc-200 bg-white text-zinc-900 shadow-2xl">
                {branches.map((branch) => (
                  <SelectItem
                    key={branch.publicId}
                    value={branch.publicId}
                    className="focus:bg-zinc-100 focus:text-zinc-900 rounded-xl mx-1 my-1 cursor-pointer py-3"
                  >
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {/* Pickup Date */}
        <div className="w-full">
          <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
            Pickup Date
          </label>
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                className={cn(
                  "h-14 w-full justify-start text-left font-medium bg-white border-zinc-200 text-zinc-900 rounded-full hover:bg-zinc-100 hover:border-zinc-300 transition-all px-5",
                  !pickupDate && "text-zinc-500 hover:text-zinc-900",
                )}
              >
                <CalendarIcon className="mr-3 size-4 text-zinc-400 shrink-0" />
                <span className="truncate">
                  {pickupDate
                    ? format(pickupDate, "MMM dd, yyyy")
                    : "Select date"}
                </span>
              </Button>
            </PopoverTrigger>
            <PopoverContent
              className="w-auto p-0 rounded-2xl border-zinc-200 bg-white text-zinc-900 shadow-2xl"
              align="start"
            >
              <Calendar
                mode="single"
                selected={pickupDate || undefined}
                onSelect={handlePickupDate}
                disabled={limits.isPickupDayDisabled}
              />
            </PopoverContent>
          </Popover>
        </div>

        {/* Pickup Time */}
        <div className="w-full">
          <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
            Pickup Time
          </label>
          <div className="h-14 w-full bg-white border border-zinc-200 text-zinc-900 rounded-full px-5 flex items-center focus-within:border-zinc-300 transition-all">
            <TimeSelect
              value={pickupTime || "10:00"}
              onChange={handlePickupTime}
              isDisabled={limits.isPickupSlotDisabled}
              className="w-full"
            />
          </div>
          <BranchHoursBadge schedule={schedule} date={pickupDate} kind="pickup" />
        </div>

        {customerMonthly ? (
          <>
            {/* Monthly: exactly 30 days; the return follows the pickup, read-only */}
            <div className="w-full">
              <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
                Rental Length
              </label>
              <div className="h-14 w-full bg-zinc-50 border border-zinc-200 text-zinc-900 rounded-full px-5 flex items-center font-medium text-sm">
                {CUSTOMER_MONTHLY_LABEL}
              </div>
            </div>
            <div className="w-full">
              <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
                Return
              </label>
              <div
                aria-live="polite"
                className="h-14 w-full bg-zinc-50 border border-zinc-200 text-zinc-900 rounded-full px-5 flex items-center gap-3 font-medium"
              >
                <CalendarIcon className="size-4 text-zinc-400 shrink-0" />
                <span className="truncate text-sm">
                  {returnDate ? `${format(returnDate, "EEE, d MMM")}, ${returnTime || "10:00"}` : "—"}
                </span>
              </div>
              <BranchHoursBadge schedule={schedule} date={returnDate} kind="return" />
            </div>
          </>
        ) : usePackages ? (
          <>
            {/* Rental length — 12 hours or whole days; the return follows */}
            <div className="w-full">
              <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
                Rental Length
              </label>
              <PackageSelect
                state={pkg}
                onSelect={choosePackage}
                triggerClassName="!h-14 w-full bg-white border-zinc-200 text-zinc-900 rounded-full hover:bg-zinc-100 hover:border-zinc-300 transition-all px-5 font-medium"
              />
            </div>

            {/* Fleet: 0–11 extra hours on top of the package (Extra Hour Rate) */}
            {packageMode === "fleet" && (
              <div className="w-full">
                <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
                  Extra Hours
                </label>
                <ExtraHoursSelect
                  state={pkg}
                  onSelect={chooseExtraHours}
                  triggerClassName="!h-14 w-full bg-white border-zinc-200 text-zinc-900 rounded-full hover:bg-zinc-100 hover:border-zinc-300 transition-all px-5 font-medium"
                />
              </div>
            )}

            {/* Return — computed, read-only */}
            <div className="w-full">
              <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
                Return
              </label>
              <div
                aria-live="polite"
                className="h-14 w-full bg-zinc-50 border border-zinc-200 text-zinc-900 rounded-full px-5 flex items-center gap-3 font-medium"
              >
                <CalendarIcon className="size-4 text-zinc-400 shrink-0" />
                <span className="truncate text-sm">
                  {pkg.selected ? formatPackageReturn(pkg.returnAt) : "—"}
                </span>
              </div>
              <BranchHoursBadge schedule={schedule} date={returnDate} kind="return" />
            </div>
          </>
        ) : (
          <>
        {/* Return Date */}
        <div className="w-full">
          <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
            Return Date
          </label>
          <Popover>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                className={cn(
                  "h-14 w-full justify-start text-left font-medium bg-white border-zinc-200 text-zinc-900 rounded-full hover:bg-zinc-100 hover:border-zinc-300 transition-all px-5",
                  !returnDate && "text-zinc-500 hover:text-zinc-900",
                )}
              >
                <CalendarIcon className="mr-3 size-4 text-zinc-400 shrink-0" />
                <span className="truncate">
                  {returnDate
                    ? format(returnDate, "MMM dd, yyyy")
                    : "Select date"}
                </span>
              </Button>
            </PopoverTrigger>
            <PopoverContent
              className="w-auto p-0 rounded-2xl border-zinc-200 bg-white text-zinc-900 shadow-2xl"
              align="start"
            >
              <Calendar
                mode="single"
                selected={returnDate || undefined}
                onSelect={onReturnDateChange}
                // Same calendar day as pickup stays selectable; closed days and
                // days past the booking window are not
                disabled={limits.isReturnDayDisabled}
              />
            </PopoverContent>
          </Popover>
        </div>

        {/* Return Time */}
        <div className="w-full">
          <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
            Return Time
          </label>
          <div className="h-14 w-full bg-white border border-zinc-200 text-zinc-900 rounded-full px-5 flex items-center focus-within:border-zinc-300 transition-all">
            <TimeSelect
              value={returnTime || "10:00"}
              onChange={(v) => onReturnTimeChange?.(v)}
              isDisabled={limits.isReturnSlotDisabled}
              className="w-full"
            />
          </div>
          <BranchHoursBadge schedule={schedule} date={returnDate} kind="return" />
        </div>
          </>
        )}

        {/* Category */}
        <div className="w-full">
          <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
            Category
          </label>
          <Select
            value={category}
            onValueChange={onCategoryChange}
            disabled={categoriesLoading}
          >
            <SelectTrigger className="h-14 w-full bg-white border-zinc-200 text-zinc-900 rounded-full hover:bg-zinc-100 hover:border-zinc-300 transition-all px-5">
              <div className="flex items-center gap-3 overflow-hidden">
                <Grid3X3 className="size-4 text-zinc-400 shrink-0" />
                <SelectValue />
              </div>
            </SelectTrigger>
            <SelectContent className="rounded-2xl border-zinc-200 bg-white text-zinc-900 shadow-2xl">
              {categoryOptions.map((cat) => (
                <SelectItem
                  key={cat.value}
                  value={cat.value}
                  className="focus:bg-zinc-100 focus:text-zinc-900 rounded-xl mx-1 my-1 cursor-pointer py-3"
                >
                  {cat.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {/* Sort */}
        <div className="w-full">
          <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
            Sort By
          </label>
          <Select value={sortBy} onValueChange={onSortChange}>
            <SelectTrigger className="h-14 w-full bg-white border-zinc-200 text-zinc-900 rounded-full hover:bg-zinc-100 hover:border-zinc-300 transition-all px-5">
              <div className="flex items-center gap-3 overflow-hidden">
                <ArrowUpDown className="size-4 text-zinc-400 shrink-0" />
                <SelectValue />
              </div>
            </SelectTrigger>
            <SelectContent className="rounded-2xl border-zinc-200 bg-white text-zinc-900 shadow-2xl">
              {SORT_OPTIONS.map((opt) => (
                <SelectItem
                  key={opt.value}
                  value={opt.value}
                  className="focus:bg-zinc-100 focus:text-zinc-900 rounded-xl mx-1 my-1 cursor-pointer py-3"
                >
                  {opt.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {/* Quick durations (#5) + booking window (#15) */}
      <div className="mt-5 relative z-10 flex flex-col sm:flex-row sm:items-start gap-3 sm:gap-6 ml-2">
        {usePackages ? (
          <div className="space-y-1.5">
            <PackageQuickChips state={pkg} onSelect={choosePackage} />
            <PackageHints state={pkg} showExtraHoursNote={packageMode === "fleet"} />
          </div>
        ) : !monthly && !customerMonthly && onReturnDateChange && onReturnTimeChange && (
          <DurationPresetChips
            pickupDate={pickupDate}
            pickupTime={pickupTime || "10:00"}
            returnDate={returnDate}
            returnTime={returnTime || "10:00"}
            schedule={schedule}
            onApply={(date, time) => {
              onReturnDateChange(date);
              onReturnTimeChange(time);
            }}
          />
        )}
        <p className="text-[11px] font-medium text-zinc-400 sm:pt-2">
          {customerMonthly
            ? `${CUSTOMER_MONTHLY_LABEL} at each vehicle's monthly price · pickup up to ${ADVANCE_BOOKING_DAYS} days ahead`
            : monthly
            ? `Monthly rental: 30 to 180 days, pickup within the next ${ADVANCE_BOOKING_DAYS} days`
            : usePackages
              ? packageMode === "fleet"
                ? `12 hours or 1–${MAX_RENTAL_DAYS} days, plus up to ${MAX_EXTRA_HOURS} extra hours · up to ${ADVANCE_BOOKING_DAYS} days ahead`
                : `12 hours or 1–${MAX_RENTAL_DAYS} days · book up to ${ADVANCE_BOOKING_DAYS} days ahead`
              : `Book up to ${ADVANCE_BOOKING_DAYS} days ahead, up to ${MAX_RENTAL_DAYS} days long`}
        </p>
      </div>
      {limits.windowError && (
        <p className="mt-3 ml-2 relative z-10 text-sm font-semibold text-red-500">{limits.windowError}</p>
      )}

      {/* Trip type — one required choice, right after the dates and package */}
      {onTripTypeChange && (
        <div className="mt-6 relative z-10">
          <label className="block text-[10px] font-black tracking-[0.2em] text-zinc-500 uppercase mb-3 ml-2">
            Trip Type
          </label>
          <TripTypeChips value={tripType} onChange={onTripTypeChange} />
          {!tripType && <p className="mt-2 ml-2 text-xs font-medium text-[#f0500a]">{TRIP_TYPE_HINT}</p>}
          <TripRecoveryNote className="mt-2 ml-2" />
        </div>
      )}

      {/* Schedule warning banner */}
      {scheduleVerdict && scheduleVerdict.status !== "OK" && (
        <div className="mt-6 relative z-10">
          <ScheduleWarningBanner verdict={scheduleVerdict} />
        </div>
      )}

      {/* Search and Reset Row */}
      <div className="flex flex-col sm:flex-row gap-4 mt-8 pt-8 border-t border-zinc-200 relative z-10">
        {searchAddon}
        {/* Search Input */}
        <div className="flex-1 relative">
          <Search className="absolute left-6 top-1/2 -translate-y-1/2 size-5 text-zinc-400" />
          <Input
            type="text"
            placeholder={searchPlaceholder ?? "Search by make or model..."}
            value={localSearch}
            onChange={(e) => setLocalSearch(e.target.value)}
            className="h-14 pl-14 bg-white border-zinc-200 text-zinc-900 rounded-full focus-visible:ring-1 focus-visible:ring-zinc-300 focus-visible:border-zinc-300 transition-all placeholder:text-zinc-400 text-base"
          />
          {localSearch && (
            <button
              onClick={() => {
                setLocalSearch("");
                onSearchChange("");
              }}
              className="absolute right-5 top-1/2 -translate-y-1/2 p-1.5 bg-zinc-100 hover:bg-zinc-200 rounded-full text-zinc-400 hover:text-zinc-900 transition-all"
            >
              <X className="size-4" />
            </button>
          )}
        </div>

        {/* Reset Button */}
        <Button
          variant="outline"
          onClick={() => {
            setLocalSearch("");
            onReset();
          }}
          className="h-14 px-8 border-zinc-200 bg-transparent text-zinc-400 hover:bg-zinc-100 hover:text-zinc-900 rounded-full font-bold tracking-wide transition-all"
        >
          <X className="size-4 mr-2" />
          Reset
        </Button>
      </div>
    </div>
  );
};
