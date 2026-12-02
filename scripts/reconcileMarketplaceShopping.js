const { MongoClient } = require("mongodb");
const { readConfig, verifyDatabase, verifyTransactions } = require("../src/config/marketplaceStaging");
const { objectId } = require("../src/services/marketplaceStagingChat");
const { createShoppingPayment } = require("../src/services/marketplaceShoppingPayment");
const { createMarketplaceShopping } = require("../src/services/marketplaceStagingShopping");
const { createMarketplaceServices } = require("../src/services/marketplaceStagingServices");

async function run(args, env) {
  const [command, order, reference, ticket, extra] = args;
  if (extra || !(command === "list" && !order || command === "verify" && order && !reference ||
    command === "release-confirmed-closed" && order && reference && ticket)) throw new Error("Invalid reconciliation command.");
  const { uri } = readConfig(env);
  const payment = createShoppingPayment({ key: env.MARKETPLACE_STAGING_PAYSTACK_TEST_KEY,
    webhookSecret: env.MARKETPLACE_STAGING_PAYSTACK_TEST_WEBHOOK_SECRET });
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  try {
    const db = (await client.connect()).db();
    await verifyDatabase(db);
    await verifyTransactions(client, db);
    const services = createMarketplaceServices(db, client);
    const shopping = createMarketplaceShopping(db, client, payment, services.notice);
    return await shopping.reconcile({ id: order ? objectId(order) : undefined, reference, ticket });
  } finally { await client.close(); }
}

if (require.main === module) run(process.argv.slice(2), process.env)
  .then(result => console.log(JSON.stringify(result)))
  .catch(() => { console.error("Reconciliation could not establish a safe outcome. Review staging configuration and provider status."); process.exitCode = 1; });
