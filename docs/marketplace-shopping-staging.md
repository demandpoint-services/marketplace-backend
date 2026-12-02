# Marketplace shopping staging

Stage 3 runs on the existing marketplace integration server and database. Its
API is under `/api/shopping`. Existing website endpoints continue to use their
current models and contracts.

## Reviewed rollout

- Review and deploy the Stage 3 files to `staging/marketplace-chat` using the
  existing `server.marketplace-staging.js` entry point. Keep the existing
  database, role, TLS, and transaction checks.
- Seed the synthetic shopping scope with
  `node scripts/marketplaceShoppingFixtures.js seed` using the staging
  environment and a securely supplied `MARKETPLACE_SHOPPING_FIXTURE_PASSWORD`.
  It reuses the existing client accounts and adds two vendor test accounts
  through the same login route. Repeating the seed preserves existing stock,
  prices and vendor passwords.
- With no gateway key, orders explicitly use the simulation adapter. To
  exercise Paystack, configure `MARKETPLACE_STAGING_PAYSTACK_TEST_KEY` in the
  server environment and point the Paystack **test** webhook at
  `/api/shopping/payment/webhook`. Configure the full canonical staging HTTPS
  URL in the Paystack dashboard. The adapter accepts only test-mode keys and
  checks transaction domain, reference, amount, currency and ownership metadata.
  If Paystack issues a separate test webhook signing secret, supply it as
  `MARKETPLACE_STAGING_PAYSTACK_TEST_WEBHOOK_SECRET`. Otherwise signatures use
  the test API key. Store both values only in the server environment.
- Use a development client with Chat, Stage 2 and
  `EXPO_PUBLIC_ENABLE_MARKETPLACE_SHOPPING=true` enabled for the existing
  marketplace staging API. Keep Google staging sign-in paused.

## State and operations

Shopping records use the `marketplace_shopping_` prefix with `users`,
`vendors`, `products`, `carts`, `cart_mutations` and `orders` suffixes.
Each document carries the `shoppingFixture` scope field with value
`stage-3-v1`. Shopping inbox entries reuse
`marketplace_service_notifications` with the same marker and an order ID.
Order history, shipments and payment state are embedded in each order.

Quotes use the existing mock logistics calculator once per vendor and label the
result as test delivery. There is no courier handoff. Order creation reserves
stock in a MongoDB transaction. The server releases expired reservations after
30 minutes if gateway initialization has not started, and releases cancelled
or authoritatively failed orders. A started Paystack attempt with an uncertain
outcome remains reserved for reconciliation, including initialization timeouts
and abandoned responses. Resolve those attempts using authoritative Paystack
verification before releasing stock or allowing another payment.

## Reconcile an unresolved payment

Run these commands from the backend repository using the verified staging
environment and its Paystack test credentials. The CLI is available to an
operator with database access. It has no public HTTP route.

- `node scripts/reconcileMarketplaceShopping.js list` shows up to 50 unresolved
  attempts, oldest first, with their order IDs and Paystack references.
- `node scripts/reconcileMarketplaceShopping.js verify ORDER_ID` verifies the
  original reference and settles a matching success or failure. Use this after
  a missed callback or interrupted initialization, including after restart.
- If the attempt remains abandoned or Paystack returns reference not found,
  ask Paystack to confirm that the exact test reference was never chargeable
  or was permanently closed without a charge. Once confirmed in a support
  ticket, run `node scripts/reconcileMarketplaceShopping.js release-confirmed-closed ORDER_ID REFERENCE TICKET_ID`.
  The CLI checks Paystack again, rejects active or unverified responses other
  than reference not found, and records the ticket and release in the same
  transaction as the inventory update. A timeout, an abandoned response, or
  reference not found alone is insufficient for release.

The fixture cleanup command is `node scripts/marketplaceShoppingFixtures.js
cleanup`. It targets only the Stage 3 marker and refuses to delete open orders
or Paystack test orders. It leaves Stage 1 and Stage 2 records in place.

Run `node --test tests/marketplaceShopping.test.js` for the isolated HTTP
lifecycle with a transaction emulator and stubbed gateway. A hosted Paystack
test-mode checkout and MongoDB staging transaction run are separate validation
steps.

After confirming the staging database identity, run
`node scripts/verifyMarketplaceShoppingTransactions.js` to test the shopping
indexes, competing reservations, and duplicate settlement against MongoDB.
The run uses fresh synthetic IDs and cleans up only its own records.
