# Palmtrent Backend Deployment

## Required
- `MONGODB_URI`
- `JWT_SECRET`
- `INTEGRATION_SECRET_KEY`
- `FRONTEND_URL`
- `API_BASE_URL`
- `CORS_ORIGINS`
- `INTERNAL_JOB_KEY`
- `GOOGLE_MAPS_API_KEY` (Google Maps Platform key with Geocoding, Places, Directions and Distance Matrix APIs enabled)
- `OPENAPI_AFRICA_PUBLIC_UNIQUE_ID`
- `OPENAPI_AFRICA_RETURN_URL`
- `WHATSAPP_PHONE_NUMBER_ID`
- `WHATSAPP_ACCESS_TOKEN`
- `WHATSAPP_VERIFY_TOKEN`
- `WHATSAPP_APP_SECRET`
- `TWILIO_ACCOUNT_SID`
- `TWILIO_AUTH_TOKEN`
- `TWILIO_PHONE_NUMBER`
- `FIREBASE_SERVICE_ACCOUNT`
- `EMAIL_HOST`
- `EMAIL_USER`
- `EMAIL_PASS`
- `EMAIL_FROM`
- `STORAGE_DRIVER`
- `UPLOAD_SCAN_COMMAND`

For `STORAGE_DRIVER=s3` or `STORAGE_DRIVER=r2`, also set `STORAGE_BUCKET`, `STORAGE_REGION`, `STORAGE_ACCESS_KEY_ID`, and `STORAGE_SECRET_ACCESS_KEY`. For Cloudflare R2, also set `STORAGE_ENDPOINT`; set `STORAGE_BASE_URL` if files should be served through a public CDN/domain.

ClicknPay/OpenAPI Africa is the primary hosted payment gateway, including EcoCash/OneMoney where enabled on that provider account. The Paynow direct rail remains available for dedicated EcoCash/OneMoney processing; set `ENABLE_PAYNOW_DIRECT_RAIL=true` and configure `PAYNOW_INTEGRATION_ID`, `PAYNOW_INTEGRATION_KEY`, `PAYNOW_RESULT_URL`, and `PAYNOW_RETURN_URL` only when that direct rail is intentionally used in production.

## Emergency super user (optional)

Set `SUPERUSER_EMAIL` and `SUPERUSER_PASSWORD` (at least 16 characters) or `SUPERUSER_PASSWORD_HASH` (a bcrypt hash) on Render to create an administrator that exists only in the environment. It signs in on the normal web sign-in form with main admin access, sessions last 8 hours, and every sign-in is written to the audit log as `super_user.login`. Changing or removing these variables ends all super user sessions immediately. Never set them on Vercel: the web build exposes its environment to every visitor.

## Health
- `GET /api/v1/health`
- `GET /api/v1/ops/readiness`
- `GET /api/v1/ops/metrics` with admin token

`/api/v1/ops/readiness` returns `503` when required production providers are missing, credentials are placeholders, MongoDB is disconnected, upload scanning is disabled, or production storage is still local without `ALLOW_LOCAL_STORAGE_IN_PRODUCTION=true`.

Upload, routing, and geocoding code paths also fail closed at runtime in production. Only set `ALLOW_LOCAL_STORAGE_IN_PRODUCTION=true`, `ALLOW_LOCATION_FALLBACK_IN_PRODUCTION=true`, or `ALLOW_ESTIMATED_DISTANCE_IN_PRODUCTION=true` as a temporary operational exception after accepting that uploads or route pricing may no longer be backed by production-grade providers.

## Release Checklist
1. Copy `.env.example` to `.env` and fill production secrets.
2. Run `npm ci`.
3. Run `npm test -- --runInBand`.
4. Run `node --check server.js`.
5. Run seeds once: `node scripts/seedAll.js`. For bus parcels (courier), also run `node scripts/seedDepots.js` to create the depots. Then assign each clerk their depot in admin Users (Edit role > Depot). A clerk without a depot cannot use the courier desk, and a clerk only handles parcels leaving from or arriving at their own depot.
   - Admin-controlled rules in Settings > Pricing: the late-cancellation fee and the transporter's share of it (Cancellations), seats for corporate accounts without a plan (Corporate teams), and whether cross-border pickup waits for every required document to be uploaded (Cross-border).
6. Configure daily `scripts/backup-mongo.ps1`.
7. Configure maintenance jobs:
   - Run `npm run jobs:maintenance -- escrow` frequently enough to release eligible escrow payouts after their grace period.
   - Run `npm run jobs:maintenance -- payouts` after rollout and periodically to backfill any released escrow payout records missing from legacy data.
   - Run `npm run jobs:maintenance -- documents` daily for vehicle and trailer document expiry alerts.
   - Run `npm run jobs:maintenance -- shipments` after rollout to link legacy shipments to bookings by booking reference for matching and POD access.
   - Schedule `npm run jobs:maintenance` at least hourly in production so escrow releases, document expiry checks, shipment maintenance, and due corporate report emails are processed.
   - Schedule `npm run jobs:maintenance -- offers` every 5 minutes. Each batch of transporters has 30 minutes to respond (Settings > Pricing > Job offers); this task alerts the next batch of eligible, not-yet-offered transporters when a window expires and tells the shipper once if no transporter has accepted after 2 hours. It is safe to run from several servers at once (each round is claimed with a conditional update). A single-instance deployment can instead set `ENABLE_OFFER_CASCADE_SCHEDULER=true` to run it in-process every 5 minutes. A round where every transporter declined moves on as soon as the last decline arrives in the app, or on the next run for WhatsApp declines.
   - The default run also includes `offers`, `complete-bookings` (marks delivered bookings completed once escrow is released, which opens ratings and earnings), `expire-payments` (cancels bookings whose payment deadline passed; runs after gateway reconciliation), `corporate-invoices` (bills each corporate account's previous month once; safe to re-run) and `corporate-invoice-reminders` (reminders, late fees, booking restriction and suspension for overdue invoices).
8. Put the API behind TLS and configure production CORS domains.

ClicknPay/OpenAPI Africa, Google Maps, WhatsApp, Firebase, SMTP email, upload scanning, and object storage require real provider credentials before production traffic. SMTP email also carries corporate invoices and insurance claim packages sent to insurers; set each insurer's claims email in the admin Insurance tab, and `API_BASE_URL` (or `API_PUBLIC_URL`) so evidence links in claim packages are absolute. Register the WhatsApp templates listed in `.env.example` with Meta before relying on out-of-window notifications. Paynow direct EcoCash/OneMoney credentials are required only when `ENABLE_PAYNOW_DIRECT_RAIL=true`.

For temporary staging smoke tests only, set `DISABLE_SMS_DELIVERY=true` to bypass Twilio delivery and phone-verification blocking during registration. Do not leave this enabled for production traffic.
