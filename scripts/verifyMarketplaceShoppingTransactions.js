const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { MongoClient, ObjectId } = require("mongodb");
const { readConfig, verifyDatabase, verifyTransactions } = require("../src/config/marketplaceStaging");
const { createMarketplaceShopping, shoppingCollections, shoppingIndexes, scope } = require("../src/services/marketplaceStagingShopping");
const { createMarketplaceServices } = require("../src/services/marketplaceStagingServices");
const { createShoppingPayment } = require("../src/services/marketplaceShoppingPayment");

async function run(env, identityOnly) {
  const { uri } = readConfig(env);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 9000 });
  try {
    const db = (await client.connect()).db();
    await verifyDatabase(db);
    await verifyTransactions(client, db);
    if (identityOnly) return "Staging identity, privileges and transaction support verified.";
    await shoppingIndexes(db);
    const tables = shoppingCollections(db);
    const indexes = await tables.orders.indexes();
    assert.ok(indexes.some(index => index.unique && index.key.openPayment === 1 &&
      index.partialFilterExpression?.openPayment === true));
    assert.ok(indexes.some(index => index.unique && index.key.checkoutKey === 1));
    assert.ok(indexes.some(index => index.unique && index.key.paymentReference === 1));
    assert.ok((await tables.cart_mutations.indexes()).some(index => index.unique && index.key.key === 1));
    const vendorUser = new ObjectId();
    const vendor = new ObjectId();
    const product = new ObjectId();
    const customers = [1, 2].map(index => ({ _id: new ObjectId(), role: "client", email: "verification-" + index + "@demandpoint.test" }));
    const customerIds = customers.map(row => row._id);
    const notice = db.collection("marketplace_service_notifications");
    const payments = createMarketplaceShopping(db, client, createShoppingPayment(), createMarketplaceServices(db, client).notice);
    try {
      await tables.users.insertOne({ ...scope, _id: vendorUser, email: "verification-" + vendorUser + "@demandpoint.test",
        role: "vendor", profileCompleted: true, isVerified: true });
      await tables.vendors.insertOne({ ...scope, _id: vendor, user: vendorUser, active: true,
        storeName: "Temporary verification vendor", pickupLocation: { state: "Lagos" } });
      await tables.products.insertOne({ ...scope, _id: product, vendor, title: "Temporary verification product", status: "active",
        hidden: false, category: "home", stock: 1, priceKobo: 100000, shipping: { weightKg: 1 } });
      const add = { action: "add", productId: String(product), quantity: 1, key: randomUUID() };
      await Promise.all([payments.mutateCart(customers[0], add), payments.mutateCart(customers[0], add)]);
      assert.equal((await payments.cart(customers[0])).count, 1);
      await payments.mutateCart(customers[1], { ...add, key: randomUUID() });
      const shippingAddress = { recipientName: "Verification", phone: "00000000000", address: "Synthetic address",
        city: "Ikeja", state: "Lagos" };
      const quotes = await Promise.all(customers.map(user => payments.quote(user, { shippingAddress })));
      const inputs = quotes.map(quote => ({ shippingAddress, quoteKey: quote.quoteKey, key: randomUUID() }));
      const results = await Promise.allSettled(customers.map((user, index) => payments.checkout(user, inputs[index])));
      const winner = results.findIndex(row => row.status === "fulfilled");
      assert.ok(winner >= 0);
      assert.equal(results[1 - winner].status, "rejected");
      assert.equal(results[1 - winner].reason.code, "CART_CHANGED");
      const order = results[winner].value;
      const buyer = customers[winner];
      assert.ok(order._id.equals((await payments.checkout(buyer, inputs[winner]))._id));
      await Promise.all([payments.simulate(buyer, order._id, "success"), payments.simulate(buyer, order._id, "success")]);
      assert.equal((await tables.products.findOne({ ...scope, _id: product })).stock, 0);
      assert.equal((await payments.cart(buyer)).count, 0);
      assert.equal(await tables.orders.countDocuments({ ...scope, customer: { $in: customerIds } }), 1);
      assert.equal(await notice.countDocuments({ ...scope, orderId: order._id, type: "order_paid" }), 2);
      return "Shopping indexes, concurrent reservation, checkout replay and settlement verified on staging MongoDB.";
    } finally {
      const filter = { ...scope, customer: { $in: customerIds } };
      const orders = await tables.orders.find(filter).project({ _id: 1 }).toArray();
      await notice.deleteMany({ ...scope, orderId: { $in: orders.map(row => row._id) } });
      await tables.orders.deleteMany(filter);
      await tables.cart_mutations.deleteMany(filter);
      await tables.carts.deleteMany(filter);
      await tables.products.deleteOne({ ...scope, _id: product });
      await tables.vendors.deleteOne({ ...scope, _id: vendor });
      await tables.users.deleteOne({ ...scope, _id: vendorUser });
    }
  } finally { await client.close(); }
}
run(process.env, process.argv[2] === "--identity-only").then(console.log).catch(error => {
  console.error("Staging shopping verification failed:", error.name, error.code ?? "");
  process.exitCode = 1;
});
