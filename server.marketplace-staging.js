const { once } = require("node:events");
const { MongoClient } = require("mongodb");
const { DATABASE, readConfig, verifyDatabase, verifyTransactions } = require("./src/config/marketplaceStaging");
const { createChat, verifyIndexes, chatCollection } = require("./src/services/marketplaceStagingChat");
const { createMarketplaceServices } = require("./src/services/marketplaceStagingServices");
const { createMarketplaceStagingApp } = require("./src/marketplaceStagingApp");
const { createMarketplaceShopping, shoppingIndexes } = require("./src/services/marketplaceStagingShopping");
const { createShoppingPayment } = require("./src/services/marketplaceShoppingPayment");

async function startMarketplaceStaging(env) {
  const { uri, secret, port } = readConfig(env);
  const payment = createShoppingPayment({ key: env.MARKETPLACE_STAGING_PAYSTACK_TEST_KEY,
    webhookSecret: env.MARKETPLACE_STAGING_PAYSTACK_TEST_WEBHOOK_SECRET });
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  let server;
  let sweep;
  let releasing;
  try {
    await client.connect();
    const db = client.db();
    await verifyDatabase(db);
    await verifyIndexes(db);
    await verifyTransactions(client, db);
    await chatCollection(db, "bookings").createIndex({ client: 1, clientMutationId: 1 }, {
      name: "service_booking_mutation", unique: true, partialFilterExpression: { clientMutationId: { $type: "string" } },
    });
    await chatCollection(db, "bookings").createIndex({ client: 1, _id: -1 });
    await chatCollection(db, "bookings").createIndex({ artisan: 1, _id: -1 });
    const serviceNotifications = db.collection("marketplace_service_notifications");
    await serviceNotifications.createIndex({ recipient: 1, _id: -1 });
    await serviceNotifications.createIndex({ recipient: 1, isRead: 1 });
    const services = createMarketplaceServices(db, client);
    await shoppingIndexes(db);
    const shopping = createMarketplaceShopping(db, client, payment, services.notice);
    server = createMarketplaceStagingApp({ users: chatCollection(db, "users"),
      chat: createChat(db, client, { recordServiceNotification: services.notice }), services, shopping, secret,
      trustProxy: env.RENDER === "true" ? 1 : false }).listen(port, "0.0.0.0");
    await once(server, "listening");
    sweep = setInterval(() => {
      if (!releasing) releasing = shopping.releaseExpired()
        .catch(() => console.error("Shopping reservation cleanup failed."))
        .finally(() => { releasing = undefined; });
    }, 60000).unref();
  } catch {
    server?.close();
    await client.close().catch(() => {});
    throw new Error("Marketplace staging could not verify its database, indexes, transactions, or listener.");
  }
  let closing;
  return () => closing ??= (async () => {
    clearInterval(sweep);
    const force = setTimeout(() => server.closeAllConnections(), 10000).unref();
    try { await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
    finally { clearTimeout(force); await releasing; await client.close(); }
  })();
}

if (require.main === module) {
  startMarketplaceStaging(process.env).then(close => {
    console.log("Marketplace staging listening.");
    const shutdown = () => close().catch(() => { process.exitCode = 1; });
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { startMarketplaceStaging, DATABASE };
