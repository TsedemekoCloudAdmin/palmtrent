# Palmtrent Implementation Status

Last reviewed 2026-12-29 against the requirement documents in `palmtrent_mobile/*.pdf`.
The original Phase 1/2 plan (history, verification, vehicle photos, disputes, corporate
API, WhatsApp service) is built; this file tracks what is left.

## Product decisions (2026-12-29)

- Cash jobs: transporters accept and complete them, then remit the commission. Unpaid
  commission past the grace period (Settings > Pricing, default 48h) blocks new jobs
  until paid.
- Both the shipper platform fee and the transporter commission are charged; both are set
  in Monetization > Commission Rules.
- All rates are set on the platform (Settings > Pricing and Commission Rules), not in code.
- Insurance claims: Palmtrent reviews, then submits to the insurer, who decides and pays.
  Platform disputes are still settled by Palmtrent through escrow.

## Done in the 2026-12-29 review

- Maps moved from Mapbox to Google Maps Platform.
- Pricing: credit-term surcharges, transporter joining fees, plan commission discounts,
  admin Pricing settings, cross-border fares from per-km rates.
- Security: server-side pricing, gateway-only payment confirmation, locked-down booking
  edits, server-priced insurance, corporate invoices and credit set by Palmtrent only,
  SOS context limited to booking parties.
- Jobs: atomic acceptance on every path (app, matching, courier, WhatsApp); every job needs
  a compliant vehicle the licence covers; cash jobs broadcast and settle after delivery.
- Pickup and delivery always go through the checklists (safety check, photos, signature,
  POD), for transporters and assigned drivers.
- Disputes desk wired to app disputes; split rulings pay the transporter.
- Insurance claims forwarded to insurers with a full package; referral commission in the ledger.
- Cross-border bookings carry destination, border post, customs details and documents;
  border/documentation fees go to the platform and the Yellow Card premium to the insurer.
- Verification: Blue Book, insurance, vehicle photos, proof of address, police clearance,
  references, licence class; admin approval refused while documents are missing.
- Corporate month-end invoicing with reminders, late fees, restriction and suspension.
- Booking templates for repeat routes (shared across a corporate team).
- WhatsApp: tracking replies, real earnings, templates outside the 24h window.

## Operator setup still required

- Real Google Maps browser key in `palmtrent_mobile/app.json` and `GOOGLE_MAPS_API_KEY`.
- Register the WhatsApp templates listed in `palmtrent_backend/.env.example`.
- Production SMTP, each insurer's claims email (Admin > Insurance), and `API_BASE_URL`.
- Schedule `npm run jobs:maintenance` hourly (see `palmtrent_backend/DEPLOYMENT.md`).
- Existing approved transporters without a licence class/expiry on file must resubmit
  verification before they can take new jobs.
- `technology stack.pdf` is a copy of `disputes.pdf`; the real stack document is missing.

## Known gaps (not yet built)

Booking flow
- Offers do not cascade after 30 minutes; no 2-hour "no transporter found" notice
  (needs a scheduler faster than the hourly maintenance cron).
- Driver trust levels; COD eligibility rules (job count, rating, value cap).
- SMS in the booking flow, pickup reminders, counter offers, blind 48h ratings,
  early escrow release on shipper approval, route/geofence alerts.

Cross-border
- Per-destination fees are not editable in the admin (seeded only).
- Driver passport and cross-border experience checks, Phase 2 countries, add-ons
  (broker, express lane), duty estimates, FX.
- Document attachments are photos only (no PDF picker); failed uploads cannot be retried.

Verification and safety
- Incident, fatigue and speed reporting have no client; three-strike/blacklist rules,
  training/quiz before activation, prohibited-goods checks.
- Driver licence expiry alerts; police clearance renewal tracking.

Insurance and disputes
- No in-app claim status screen; no insurer webhook (decisions are recorded by admins).
- Annual transporter policies, quote comparison on mobile, certificates.
- Dispute severity triage, case assignment, "My disputes" screen, appeals.

WhatsApp
- Shipper bookings list, insurance upsell, payment method choice; transporter offers and
  checklists; support tickets; Shona/Ndebele.

Channels
- USSD has no implementation.
