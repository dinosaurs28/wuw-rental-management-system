import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { ArrowRight, Check, ChevronLeft, ChevronRight, Copy, Ticket } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { offersPublicService, type PublicOffer } from "@/services/offers.service";
import { copyText, formatIstDay, formatOfferDiscount } from "@/lib/offers";
import { openGetTheApp } from "@/lib/deepLink";
import { cn } from "@/lib/utils";

// Home page offers (Dec 2026): live offer posters open once per browser
// session as a popup, instead of replacing the hero image.

const SEEN_KEY = "wuw.offerPopupSeen";
const OPEN_DELAY_MS = 1200;

function alreadySeen(): boolean {
  try {
    return sessionStorage.getItem(SEEN_KEY) === "1";
  } catch {
    return false;
  }
}
function markSeen() {
  try {
    sessionStorage.setItem(SEEN_KEY, "1");
  } catch {
    /* private mode — the popup may show again, that's fine */
  }
}

export function OfferPopup() {
  const { data } = useQuery({
    queryKey: ["public-offers", "all"],
    queryFn: () => offersPublicService.list(null),
    staleTime: 60_000,
    retry: 1,
  });
  const offers = data?.data ?? [];
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);

  useEffect(() => {
    if (offers.length === 0 || alreadySeen()) return;
    const t = window.setTimeout(() => {
      setOpen(true);
      markSeen();
    }, OPEN_DELAY_MS);
    return () => window.clearTimeout(t);
  }, [offers.length]);

  if (offers.length === 0) return null;
  const offer = offers[Math.min(index, offers.length - 1)];
  const multiple = offers.length > 1;
  const go = (d: number) => setIndex((i) => (i + d + offers.length) % offers.length);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className="gap-0 overflow-hidden rounded-2xl border-0 p-0 sm:max-w-md [&>button[data-slot=dialog-close]]:top-3 [&>button[data-slot=dialog-close]]:right-3 [&>button[data-slot=dialog-close]]:rounded-full [&>button[data-slot=dialog-close]]:bg-black/55 [&>button[data-slot=dialog-close]]:p-1.5 [&>button[data-slot=dialog-close]]:text-white [&>button[data-slot=dialog-close]]:opacity-100"
        onKeyDown={(e) => {
          if (!multiple) return;
          if (e.key === "ArrowLeft") go(-1);
          if (e.key === "ArrowRight") go(1);
        }}
      >
        <OfferBody key={offer.publicId} offer={offer} onDone={() => setOpen(false)} />

        {multiple && (
          <div className="flex items-center justify-center gap-2 pb-4">
            <button
              type="button"
              onClick={() => go(-1)}
              aria-label="Previous offer"
              className="inline-flex size-8 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 hover:text-gray-900"
            >
              <ChevronLeft className="size-4" />
            </button>
            {offers.map((o, i) => (
              <button
                key={o.publicId}
                type="button"
                onClick={() => setIndex(i)}
                aria-label={`Show offer ${i + 1}: ${o.title}`}
                aria-current={i === index ? "true" : undefined}
                className="flex h-6 items-center px-0.5"
              >
                <span
                  className={cn(
                    "block h-1.5 rounded-full transition-all duration-300",
                    i === index ? "w-5 bg-[#FF5F00]" : "w-1.5 bg-gray-300",
                  )}
                />
              </button>
            ))}
            <button
              type="button"
              onClick={() => go(1)}
              aria-label="Next offer"
              className="inline-flex size-8 items-center justify-center rounded-full text-gray-500 hover:bg-gray-100 hover:text-gray-900"
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function OfferBody({ offer, onDone }: { offer: PublicOffer; onDone: () => void }) {
  const navigate = useNavigate();
  const coupon = offer.couponCode && offer.coupon ? offer.coupon : null;
  const ctaLabel = offer.ctaLabel ?? "Get the app";

  // Booking is app-only: a poster linked to a vehicle opens it in the app,
  // anything else goes to this phone's store (or the store buttons on desktop).
  const openLink = () => {
    onDone();
    if (offer.linkType === "VEHICLE" && offer.linkTarget) {
      navigate(`/app/vehicle/${encodeURIComponent(offer.linkTarget)}`);
      return;
    }
    openGetTheApp();
  };

  return (
    <div>
      <button type="button" onClick={openLink} className="block w-full bg-neutral-900" aria-label={ctaLabel}>
        <img
          src={offer.imageUrl}
          alt={offer.title}
          decoding="async"
          draggable={false}
          className="mx-auto block max-h-[55vh] w-full select-none object-contain"
        />
      </button>

      <div className="space-y-3 px-5 pt-4 pb-5">
        <div>
          {offer.branch && (
            <p className="text-[11px] font-bold uppercase tracking-[0.2em] text-[#FF5F00]">
              Offer · {offer.branch.name}
            </p>
          )}
          <DialogTitle className="mt-1 text-xl font-black uppercase leading-tight tracking-tight text-gray-900">
            {offer.title}
          </DialogTitle>
          <DialogDescription className={cn("mt-1 text-sm text-gray-600", !offer.subtitle && "sr-only")}>
            {offer.subtitle ?? "Offer available in the WUW Rentals app"}
          </DialogDescription>
        </div>

        {coupon && (
          <div className="space-y-1">
            <CouponTicket code={coupon.code} />
            <p className="text-xs text-gray-500">
              {formatOfferDiscount(coupon)} · Valid till {formatIstDay(coupon.validUntil)} · Use it in the app
            </p>
          </div>
        )}

        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={onDone}
            className="h-11 flex-1 rounded-full border border-gray-200 text-sm font-semibold text-gray-700 hover:bg-gray-50"
          >
            Not now
          </button>
          <button
            type="button"
            onClick={openLink}
            className="inline-flex h-11 flex-[1.4] items-center justify-center gap-2 rounded-full bg-[#FF5F00] px-4 text-sm font-bold uppercase tracking-wider text-white hover:bg-[#E55500]"
          >
            <span className="truncate">{ctaLabel}</span>
            <ArrowRight className="size-4 shrink-0" />
          </button>
        </div>
      </div>
    </div>
  );
}

/** Dashed "ticket" with the code and a Copy button. */
function CouponTicket({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(t);
  }, [copied]);

  const onCopy = async () => {
    if (await copyText(code)) {
      setCopied(true);
      toast.success(`Code ${code} copied`);
    } else {
      toast.error("Couldn't copy the code — please note it down.");
    }
  };

  return (
    <div className="inline-flex h-11 max-w-full items-stretch overflow-hidden rounded-xl border-2 border-dashed border-[#FF5F00]/50 bg-orange-50 text-gray-900">
      <span className="flex min-w-0 items-center gap-1.5 px-3.5 font-mono text-base font-black tracking-wider">
        <Ticket className="size-4 shrink-0 text-[#FF5F00]" />
        <span className="truncate">{code}</span>
      </span>
      <button
        type="button"
        onClick={onCopy}
        aria-label={copied ? `Code ${code} copied` : `Copy code ${code}`}
        className="flex shrink-0 items-center gap-1.5 border-l-2 border-dashed border-[#FF5F00]/40 px-3.5 text-sm font-semibold hover:bg-orange-100"
      >
        {copied ? <Check className="size-4 text-emerald-600" /> : <Copy className="size-4" />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}
