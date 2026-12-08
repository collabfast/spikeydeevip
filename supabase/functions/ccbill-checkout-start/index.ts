import { testBillingScopeFailure, fakSandboxSelected, readFakConfiguration, isApprovedFakCheckoutUrl, FAK_OFFER_ID } from "../_shared/ccbill-fak-sandbox.ts";
import type { CheckoutOfferReader } from "../_shared/thirty-day-intro-offer.ts";
import { THIRTY_DAY_INTRO, readVerifiedIntroCheckoutPrice } from "../_shared/thirty-day-intro-offer.ts";
import { hashSetupToken } from "../_shared/membership-setup-security.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

type PaidPlan =
  | "two_day_pass"
  | "thirty_day"
  | "twelve_month"
  | "lifetime";

const PLAN_URL_ENV: Record<PaidPlan, string> = {
  lifetime: "CCBILL_LIFETIME_URL",
  twelve_month: "CCBILL_12_MONTH_URL",
  thirty_day: "CCBILL_30_DAY_URL",
  two_day_pass: "CCBILL_2_DAY_URL",
};
const allowedPlans = new Set<PaidPlan>([
  "two_day_pass",
]);
function generateCheckoutStatusToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));

  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
export async function handleCcbillCheckoutStart(
  req: Request,
  clientFactory: typeof createClient = createClient,
  checkoutOffer: CheckoutOfferReader = readVerifiedIntroCheckoutPrice,
) {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders(),
    });
  }

  const scopeFailure = testBillingScopeFailure();
  if (scopeFailure) return scopeFailure;
  try {
    const sandbox = fakSandboxSelected() ? readFakConfiguration() : null;
    const body = await req.json();
    const checkOnly = body?.checkOnly === true
    
const plan = body?.plan as PaidPlan;
const email = String(body?.email ?? "")
  .trim()
  .toLowerCase();

    if (!checkOnly && !allowedPlans.has(plan)) {
  return json({ ok: false, message: "Invalid membership plan." }, 400);
}

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return json({ ok: false, message: "Invalid email address." }, 400);
    }

    const admin = clientFactory(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    // Prevent a customer from accidentally buying a second membership
    // with an email address that already has active, unexpired access.
    const { data: existingMemberships, error: membershipLookupError } =
      await admin
        .from("memberships")
        .select("id, plan, status, expires_at, customer_email")
        .eq("customer_email", email)
        .eq("status", "active")
        .order("created_at", { ascending: false });

    if (membershipLookupError) {
      console.error(
        "Could not check for an existing membership:",
        membershipLookupError,
      );

      return json(
        {
          ok: false,
          message:
            "We could not verify your membership status right now. Please try again.",
        },
        500,
      );
    }

    const now = Date.now();

    const activeMembership =
      existingMemberships?.find((membership) => {
        // Null expiration is treated as non-expiring access.
        if (!membership.expires_at) {
          return true;
        }

        const expiration = new Date(
          membership.expires_at,
        ).getTime();

        return (
          Number.isFinite(expiration) &&
          expiration > now
        );
      }) ?? null;

    if (activeMembership) {
      // Return 200 intentionally so the frontend receives this exact
      // customer-friendly message in `data` instead of a generic
      // Edge Function invocation error.
      return json({
        ok: false,
        code: "ACTIVE_MEMBERSHIP_EXISTS",
        message:
          "You already have an active SpikeyDeeVIP membership under this email. Please log in to your existing account instead. If you forgot your password, use Reset Password.",
      });
    }
if (checkOnly) {
  return json({
    ok: true,
    available: true,
  });
}
const checkoutBaseUrl =
  (sandbox ? Deno.env.get("CCBILL_SANDBOX_30_DAY_URL") : Deno.env.get(PLAN_URL_ENV[plan])) ?? "";

    if (!checkoutBaseUrl) {
      return json(
        {
          ok: false,
         message: `Missing ${PLAN_URL_ENV[plan]} Edge Function secret.`,
        },
        500,
      );
    }
if (sandbox && plan !== "two_day_pass") {
  return json({ ok: false, message: "Only the 2-day pass is available." }, 403);
}
let parsedCheckoutUrl: URL;
try {
  parsedCheckoutUrl = new URL(checkoutBaseUrl);
} catch {
  return json({ ok: false, message: "CCBill checkout URL is invalid." }, 503);
}
if (sandbox && !isApprovedFakCheckoutUrl(parsedCheckoutUrl, sandbox)) {
  return json({ ok: false, message: "Sandbox checkout URL host is not explicitly approved." }, 503);
}
// Require the confirmed merchant for this offer; never alter another plan's URL.
if (!sandbox && plan === "thirty_day" && (
  Deno.env.get("CCBILL_CLIENT_ACCNUM") !== THIRTY_DAY_INTRO.merchantAccount ||
  Deno.env.get("CCBILL_CLIENT_SUBACC") !== THIRTY_DAY_INTRO.merchantSubaccount
)) {
  return json({ ok: false, message: "Verified introductory-offer merchant configuration required." }, 503);
}
if (plan === "thirty_day") {
  const verifiedPrice = sandbox
    ? sandbox.priceId
    : checkoutOffer(parsedCheckoutUrl);
  if (verifiedPrice === null) {
    return json({ ok: false, message: "CCBill introductory checkout URL/price mapping is not verified." }, 503);
  }
  if (verifiedPrice !== (sandbox?.priceId ?? THIRTY_DAY_INTRO.priceId)) {
    return json({ ok: false, message: "Checkout URL does not identify the verified introductory price." }, 403);
  }
}
const statusToken = generateCheckoutStatusToken();
const statusTokenHash = await hashSetupToken(statusToken);
    const { data: checkout, error } = await admin
      .from("membership_checkouts")
.insert({
  customer_email: email,
  plan,
  status: "pending",
  status_token_hash: statusTokenHash,
  ...(plan === "thirty_day" ? { offer_id: sandbox ? FAK_OFFER_ID : THIRTY_DAY_INTRO.id } : {}),
  ...(sandbox ? { provider_context: sandbox } : {}),
})
      .select("id")
      .single();

    if (error || !checkout?.id) {
      throw new Error(
        error?.message ?? "Could not create checkout record.",
      );
    }

    const url = parsedCheckoutUrl;

    // CCBill recognizes "email" as a payment-form variable.
    url.searchParams.set("email", email);

    // CCBill returns the sandbox checkout reference in NewSaleSuccess.
    url.searchParams.set("checkout_id", checkout.id);

return json({
  ok: true,
  checkoutId: checkout.id,
  checkoutUrl: url.toString(),
  statusToken,
  ...(plan === "thirty_day" ? { billingTerms: sandbox ? { ...sandbox, id: FAK_OFFER_ID, plan: "thirty_day" } : THIRTY_DAY_INTRO } : {}),
});
  } catch (error) {
    console.error(error);

    return json(
      {
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : "Could not start checkout.",
      },
      500,
    );
  }
}

if (import.meta.main) {
  Deno.serve((req) => handleCcbillCheckoutStart(req));
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json",
    },
  });
}
