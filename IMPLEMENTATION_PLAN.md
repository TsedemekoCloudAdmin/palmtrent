# Palmtrent Implementation Status

Last reviewed 2026-12-29 against the requirement documents in `palmtrent_mobile/*.pdf`.
The original Phase 1/2 plan (history, verification, vehicle photos, disputes, corporate
API, WhatsApp service) is built; this file now tracks what is left.

## Done in the 2026-12-29 review

- Maps moved from Mapbox to Google Maps Platform (server key + WebView browser key).
- Pricing: credit-term surcharges (Net 30/60/90), transporter joining fees, plan
  commission discounts applied at assignment and on cash-job remittance.
- Security: server-side booking pricing, payment confirmation only from the gateway,
  locked-down `updateBooking`, server-priced insurance policies, corporate invoices
  settled by Palmtrent admins only, SOS context limited to booking parties.
- Reliability: atomic job acceptance, overdue payment expiry job, dispute desk wired to
  the claims that the app files, split rulings release the transporter's share.
- WhatsApp: track list replies, real earnings, template fallback outside the 24h window.
- Cross-border document storage fixed; vehicle documents require an expiry date.

## Operator setup still required

- Real Google Maps browser key in `palmtrent_mobile/app.json` (`googleMapsApiKey` is a
  placeholder) and `GOOGLE_MAPS_API_KEY` on the server.
- Register the WhatsApp templates listed in `palmtrent_backend/.env.example`.
- `technology stack.pdf` is a copy of `disputes.pdf`; the real stack document is missing.

## Needs a product decision

- Cash jobs: commission before accepting (current) or before completing delivery (doc)?
  Should `cash_agent` (shipper pays Palmtrent) require transporter remittance at all?
- Transporters pay a 15% commission on top of the shipper's platform fee; the
  how-it-works doc implies only the shipper fee.
- Which rates are the source of truth where model defaults, seeds and docs disagree
  (digital 12% vs 8.5%, agent 12% vs 9%, cross-border +2%, documentation fee $25-35 vs $20-30).
- Yellow Card: charged per booking to the shipper (current) or bought monthly by the transporter?
- Claims: decided by Palmtrent admins (current) or forwarded to the insurer?
- Disputes: mediation/arbitration in-app or offline; $50 appeal fee; 7-day appeal window.

## Known gaps (not yet built)

Cross-border
- Mobile cross-border bookings post to `/bookings/create-with-payment` with only
  `isCrossBorder`; destination, border post, documents and per-destination pricing are dropped.
- Cross-border surcharge, documentation fee and Yellow Card premium are paid to the
  transporter instead of the platform/insurer; base fare is fixed at $800.
- No HS code / origin / dangerous-goods fields, cargo-specific documents, driver
  passport or cross-border experience checks, Phase 2 countries.

Booking flow (how it works)
- Offers do not cascade after 30 minutes; no 2-hour "no transporter found" notice
  (needs a scheduler faster than the hourly maintenance cron).
- Cash on pickup/delivery bookings have no route to broadcast.
- Corporate month-end invoicing, reminders, late fees and suspension.
- Driver trust levels and penalties for unpaid commission; COD eligibility rules.
- SMS in the booking flow, pickup reminders, counter offers, blind 48h ratings,
  early escrow release on shipper approval, route/geofence alerts.

Verification and safety
- Missing uploads: Blue Book, insurance certificate, vehicle photos, proof of address,
  references, police clearance; license class not enforced; no shipper ID checks.
- Driver licence expiry alerts; admin verification decisions are not notified.
- Pre-trip checklist is not sent to or enforced by the server; incident, fatigue and
  speed reporting have no client.
- Job acceptance does not require a compliant vehicle when none is selected.

Insurance
- Provider commission (8-10%, renewals 5%) is not recorded in the ledger.
- Rates differ from the doc (0.45% vs 1.5% domestic); no mobile quote comparison,
  annual transporter policies or certificates.

Disputes and WhatsApp
- Severity triage, case assignment, "My disputes" screen, appeals.
- WhatsApp shipper flow: bookings list, insurance upsell, payment method choice;
  transporter offers and checklists; support tickets; Shona/Ndebele.

Channels
- USSD has no implementation.
- Booking templates for repeat routes (business accounts).
