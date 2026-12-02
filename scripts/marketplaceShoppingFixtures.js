const bcrypt = require("bcryptjs");
const { MongoClient, ObjectId } = require("mongodb");
const { readConfig, verifyDatabase, verifyTransactions } = require("../src/config/marketplaceStaging");
const { shoppingCollections, shoppingIndexes, scope } = require("../src/services/marketplaceStagingShopping");

const media = "https://marketplace-integration-staging.onrender.com/api/shopping/fixture-media/";
const fixtureId = (group, n) => new ObjectId("d30000000000000000" + group + String(n).padStart(4, "0"));
const catalogue = [
  { title: "Sample furniture collection", category: "furniture", priceKobo: 1250000, stock: 8, image: "furniture", vendor: 1 },
  { title: "Sample handcrafted decor", category: "handmade", priceKobo: 650000, stock: 1, image: "crafts", vendor: 2 },
  { title: "Sample beauty collection", category: "beauty", priceKobo: 850000, stock: 0, image: "beauty", vendor: 2 },
  { title: "Sample unavailable product", category: "home", priceKobo: 500000, stock: 4, image: "furniture", vendor: 1, status: "archived" },
];

async function seed(db, client, password) {
  if (typeof password !== "string" || Buffer.byteLength(password) < 16 || Buffer.byteLength(password) > 72) {
    throw new Error("Set a synthetic MARKETPLACE_SHOPPING_FIXTURE_PASSWORD of 16–72 bytes.");
  }
  const encrypted = await bcrypt.hash(password, 12);
  const { products, vendors, users } = shoppingCollections(db);
  await client.withSession(session => session.withTransaction(async () => {
    for (const i of [1, 2]) {
      const _id = fixtureId("01", i);
      const storeName = i === 1 ? "Sample Home Store" : "Sample Craft Store";
      await users.updateOne({ ...scope, _id }, { $setOnInsert: { email: "shop-vendor-" + i + "@demandpoint.test",
        password: encrypted, role: "vendor", name: storeName, isVerified: true, profileCompleted: true, isSuspended: false } },
      { session, upsert: true });
      await vendors.updateOne({ ...scope, _id: fixtureId("02", i) }, { $setOnInsert: {
        user: _id, storeName, active: true, pickupLocation: { state: i === 1 ? "Lagos" : "Oyo", country: "Nigeria" },
      } }, { session, upsert: true });
    }
    for (const [index, item] of catalogue.entries()) {
      await products.updateOne({ ...scope, _id: fixtureId("03", index + 1) }, { $setOnInsert: {
        title: item.title, category: item.category, priceKobo: item.priceKobo, stock: item.stock,
        description: "Synthetic catalogue listing for marketplace staging.",
        images: [{ url: media + item.image + ".jpg", alt: item.title }], vendor: fixtureId("02", item.vendor),
        status: item.status ?? "active", shipping: { weightKg: index === 0 ? 3 : 1 },
      } }, { session, upsert: true });
    }
  }));
}

async function cleanup(db, client) {
  const tables = shoppingCollections(db);
  await client.withSession(session => session.withTransaction(async () => {
    if (await tables.orders.countDocuments({ ...scope, $or: [{ openPayment: true }, { paymentMode: "paystack_test" }] }, { session })) {
      throw new Error("Resolve pending payments and retain Paystack test orders for reconciliation.");
    }
    await db.collection("marketplace_service_notifications").deleteMany({ orderId: { $exists: true }, shoppingFixture: scope.shoppingFixture }, { session });
    for (const table of Object.values(tables)) await table.deleteMany(scope, { session });
  }));
}

async function main(mode, env) {
  if (!["seed", "cleanup"].includes(mode)) throw new Error("Select seed or cleanup.");
  const { uri } = readConfig(env);
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
  try {
    await client.connect();
    const db = client.db();
    await verifyDatabase(db);
    await verifyTransactions(client, db);
    if (mode === "seed") {
      await shoppingIndexes(db);
      await seed(db, client, env.MARKETPLACE_SHOPPING_FIXTURE_PASSWORD);
    } else await cleanup(db, client);
  } finally { await client.close(); }
}

if (require.main === module) main(process.argv[2], process.env)
  .then(() => console.log("Shopping fixture operation completed."))
  .catch(() => { console.error("Shopping fixture operation failed."); process.exitCode = 1; });
module.exports = { seed, cleanup };
