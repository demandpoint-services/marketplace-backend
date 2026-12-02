const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const { once } = require("node:events");
const { test } = require("node:test");
const jwt = require("jsonwebtoken");
const { BSON, ObjectId } = require("mongodb");
const { createMarketplaceStagingApp, issuer, audience, synthetic } = require("../src/marketplaceStagingApp");
const { createMarketplaceServices } = require("../src/services/marketplaceStagingServices");
const { createMarketplaceShopping, shoppingCollections, scope } = require("../src/services/marketplaceStagingShopping");
const { createShoppingPayment, paymentResult } = require("../src/services/marketplaceShoppingPayment");

const clone = value => BSON.deserialize(BSON.serialize({ value })).value;
const equal = (left, right) => String(left) === String(right);
function valuesAt(row, key) {
  return key.split(".").reduce((values, part) => values.flatMap(value => value?.[part]), [row]);
}
function match(row, filter) {
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some(branch => match(row, branch));
    const values = valuesAt(row, key);
    return values.some(value => {
      if (expected?.$in) return expected.$in.some(item => equal(value, item));
      if (expected?.$gte !== undefined && !(value >= expected.$gte)) return false;
      if (expected?.$lte !== undefined && !(value <= expected.$lte)) return false;
      if (expected?.$gte !== undefined || expected?.$lte !== undefined) return true;
      if (expected?.$ne !== undefined) return !equal(value, expected.$ne);
      if (expected?.$regex) return new RegExp(expected.$regex, expected.$options).test(value);
      return equal(value, expected);
    });
  });
}

function storage() {
  let tables = {};
  let queue = Promise.resolve();
  function collection(name) {
    const table = () => tables[name] ??= [];
    return {
      async findOne(filter) {
        const row = table().find(item => match(item, filter));
        return row && clone(row);
      },
      find(filter) {
        let rows = table().filter(row => match(row, filter));
        return {
          sort(order) {
            rows.sort((a, b) => {
              for (const [key, direction] of Object.entries(order)) {
                if (a[key] < b[key]) return -direction;
                if (a[key] > b[key]) return direction;
              }
              return 0;
            });
            return this;
          },
          skip(n) { rows = rows.slice(n); return this; },
          limit(n) { rows = rows.slice(0, n); return this; },
          async toArray() { return clone(rows); },
        };
      },
      async insertOne(row) { table().push(clone({ _id: new ObjectId(), ...row })); },
      async updateOne(filter, update, options = {}) {
        let row = table().find(item => match(item, filter));
        if (!row && options.upsert) {
          row = clone({ ...filter, _id: new ObjectId() });
          table().push(row);
        }
        if (!row) return { modifiedCount: 0 };
        if (update.$set) Object.assign(row, clone(update.$set));
        for (const [key, amount] of Object.entries(update.$inc ?? {})) row[key] += amount;
        return { modifiedCount: 1 };
      },
    };
  }
  const mongo = { withSession: run => run({ withTransaction(work) {
    const result = queue.then(async () => {
      const previous = clone(tables);
      try { return await work(); }
      catch (error) { tables = previous; throw error; }
    });
    queue = result.catch(() => {});
    return result;
  } }) };
  return { db: { collection }, mongo };
}

const testKey = "sk_test_fixtureonly";
const secret = "offline-stage-three-test-key-never-used-in-deployment";
const shippingAddress = { recipientName: "Fixture customer", phone: "00000000000", address: "Test street", city: "Ikeja", state: "Lagos" };

async function setup(t, payment) {
  const { db, mongo } = storage();
  const tables = shoppingCollections(db);
  const users = db.collection("marketplace_chat_users");
  const user = (name, role, fields) => ({ _id: new ObjectId(), name, email: name + "@demandpoint.test",
    role, isVerified: true, profileCompleted: true, ...fields });
  const buyer = user("chat-client", "client", synthetic);
  const stranger = user("chat-unrelated", "client", synthetic);
  for (const identity of [buyer, stranger]) await users.insertOne(identity);
  const vendorUsers = [1, 2, 3].map(i => user("shop-vendor-" + i, "vendor", scope));
  const productIds = [];
  for (const [index, vendor] of vendorUsers.entries()) {
    await tables.users.insertOne(vendor);
    const vendorId = new ObjectId();
    await tables.vendors.insertOne({ ...scope, _id: vendorId, active: true, user: vendor._id,
      storeName: vendor.name, pickupLocation: { state: "Lagos" } });
    const product = { ...scope, _id: new ObjectId(), category: "home", title: "Product " + index, status: "active",
      vendor: vendorId, priceKobo: 100000 + index, stock: index ? 1 : 3, images: [], shipping: { weightKg: 1 } };
    await tables.products.insertOne(product);
    productIds.push(product._id);
  }
  const services = createMarketplaceServices(db, mongo);
  const shopping = createMarketplaceShopping(db, mongo, payment, services.notice);
  const app = createMarketplaceStagingApp({ users, services, shopping, secret });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port + "/api";
  async function call(path, identity, method = "GET", body, expected = 200) {
    const token = identity && jwt.sign({ id: String(identity._id) }, secret, { issuer, audience, expiresIn: "1h" });
    const response = await fetch(base + path, { method, headers: { "Content-Type": "application/json",
      ...(token && { Authorization: "Bearer " + token }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  }
  return { tables, buyer, stranger, vendorUsers, productIds, call, base, shopping };
}

const cart = (productId, key, quantity = 1) => ({ action: "add", key, productId, quantity });
const shop = "/shopping";
const quoteBody = { shippingAddress };

test("isolated HTTP lifecycle handles duplicate cart updates, changed prices, limited stock, failed and paid orders, and vendor privacy", async t => {
  const { call, buyer, stranger, vendorUsers: [vendorA, vendorB, vendorC], productIds: [first, second, third], tables, shopping } =
    await setup(t, createShoppingPayment());
  const add = (user, data) => call(shop + "/cart", user, "POST", data);
  const getQuote = who => call(shop + "/quote", who, "POST", quoteBody);
  assert.equal((await call(shop + "/products?category=home&search=Product%200&minPrice=100000")).products.length, 1);
  const mutation = cart(first, "cart-mutation-00001");
  await tables.users.updateOne({ _id: vendorC._id }, { $set: { isSuspended: true } });
  await call(shop + "/products/" + third, undefined, "GET", undefined, 404);
  await tables.products.updateOne({ _id: third }, { $set: { status: "archived" } });
  await call(shop + "/products/" + third, undefined, "GET", undefined, 404);
  await call(shop + "/cart", buyer, "POST", cart(third, "archived-cart-attempt"), 409);
  await Promise.all([add(buyer, mutation), add(buyer, mutation)]);
  assert.equal((await call(shop + "/cart", buyer)).count, 1);
  await call(shop + "/cart", buyer, "POST", { ...mutation, quantity: 2 }, 409);
  await add(buyer, cart(second, "cart-mutation-00002"));
  await add(stranger, cart(second, "cart-mutation-00003"));
  const initial = await getQuote(buyer);
  assert.equal(initial.deliveryFeeKobo, 500000);
  assert.equal(initial.items.length, 2);
  await tables.products.updateOne({ _id: first }, { $set: { priceKobo: 125000 } });
  const orderPath = shop + "/orders";
  const create = (user, quote, key, code) =>
    call(orderPath, user, "POST", { ...quoteBody, quoteKey: quote.quoteKey, key }, code);
  assert.equal((await create(buyer, initial, "checkout-attempt-0001", 409)).code, "CART_CHANGED");
  const [fresh, competing] = await Promise.all([getQuote(buyer), getQuote(stranger)]);
  const [paidCandidate, repeated] = await Promise.all([
    create(buyer, fresh, "checkout-attempt-0002"), create(buyer, fresh, "checkout-attempt-0002"),
  ]);
  assert.equal(paidCandidate._id, repeated._id);
  await create(buyer, fresh, "checkout-attempt-0003", 409);
  await create(stranger, competing, "checkout-attempt-0004", 409);
  let path = orderPath + "/" + paidCandidate._id;
  await call(path, stranger, "GET", undefined, 404);
  await call(path, vendorA, "GET", undefined, 404);
  assert.equal((await call(path + "/simulate", buyer, "POST", { outcome: "pending" })).paymentStatus, "pending");
  assert.equal((await call(path + "/verify", buyer, "POST", {})).paymentStatus, "pending");
  assert.equal((await call(path + "/simulate", buyer, "POST", { outcome: "failed" })).paymentStatus, "failed");
  assert.equal((await tables.products.findOne({ _id: second })).stock, 1);
  const successful = await create(buyer, await getQuote(buyer), "checkout-attempt-0005");
  path = orderPath + "/" + successful._id;
  await add(buyer, cart(first, "cart-mutation-00004"));
  await Promise.all([1, 2].map(() => call(path + "/simulate", buyer, "POST", { outcome: "success" })));
  assert.equal((await tables.products.findOne({ _id: second })).stock, 0);
  assert.equal((await call(shop + "/cart", buyer)).count, 1);
  const vendorOrder = await call(path, vendorA);
  assert.equal(vendorOrder.items.length, 1);
  assert.equal(vendorOrder.items[0].productId, String(first));
  await call(path + "/shipment", stranger, "PATCH", { status: "processing" }, 404);
  await call(path + "/shipment", vendorA, "PATCH", { status: "delivered" }, 409);
  await call(path + "/shipment", vendorA, "PATCH", { status: "processing" });
  await call(path + "/shipment", vendorA, "PATCH", { status: "shipped" });
  assert.equal((await call(path, buyer)).status, "partially_shipped");
  await call(path + "/shipment", vendorB, "PATCH", { status: "processing" });
  await call(path + "/shipment", vendorB, "PATCH", { status: "shipped" });
  await call(path + "/shipment", vendorB, "PATCH", { status: "delivered" });
  await call(path + "/shipment", vendorA, "PATCH", { status: "delivered" });
  assert.equal((await call(path, buyer)).status, "delivered");
  const inbox = await call("/notifications/inbox", buyer);
  assert.equal(inbox.notifications.filter(item => item.orderId === successful._id && item.type === "order_paid").length, 1);
  assert.equal((await call("/notifications/inbox", stranger)).notifications.length, 0);
  assert.equal((await call(shop + "/products/" + second)).isAvailable, false);
  const expired = await create(buyer, await getQuote(buyer), "checkout-attempt-0006");
  await tables.orders.updateOne({ _id: new ObjectId(expired._id) }, { $set: { reservationExpiresAt: new Date(0) } });
  await shopping.releaseExpired();
  assert.equal((await call(orderPath + "/" + expired._id, buyer)).status, "cancelled");
  assert.equal((await tables.products.findOne({ _id: first })).stock, 2);
});

test("Paystack adapter only accepts test configuration and authenticated authoritative verification", () => {
  const order = { _id: "order", customer: "customer", totalKobo: 30000, paymentReference: "test-reference", email: "fixture@example.test" };
  const response = { domain: "test", reference: order.paymentReference, currency: "NGN", amount: order.totalKobo,
    metadata: { orderId: order._id, customerId: order.customer }, customer: { email: order.email }, status: "success" };
  assert.equal(paymentResult(response, order), "success");
  for (const fields of [{ domain: "live" }, { currency: "USD" }, { amount: 1 }, { reference: "different" }, { metadata: {} }, { customer: {} }]) {
    assert.throws(() => paymentResult({ ...response, ...fields }, order), { code: "PAYMENT_UNCERTAIN" });
  }
  assert.equal(paymentResult({ ...response, status: "abandoned" }, order), "pending");
  assert.throws(() => createShoppingPayment({ key: "sk_live_fixture" }));
  const payment = createShoppingPayment({ key: testKey });
  const raw = Buffer.from('{"event":"charge.success"}');
  const signature = createHmac("sha512", testKey).update(raw).digest("hex");
  assert.equal(payment.validSignature(raw, signature), true);
  assert.equal(payment.validSignature(Buffer.from(raw + " "), signature), false);
  const webhookSecret = "separate-fixture-webhook-secret";
  const withSecret = createShoppingPayment({ key: testKey, webhookSecret });
  assert.equal(withSecret.validSignature(raw, signature), false);
  assert.equal(withSecret.validSignature(raw, createHmac("sha512", webhookSecret).update(raw).digest("hex")), true);
});

test("payment verification and repeated signed webhooks settle the same hosted test reference once", async t => {
  let initialized;
  let checks = 0;
  const gateway = createShoppingPayment({ key: testKey, request: async (url, request) => {
    assert.equal(new URL(url).origin, "https://api.paystack.co");
    assert.equal(request.redirect, "error");
    if (request.method === "POST") {
      initialized = JSON.parse(request.body);
      return Response.json({ status: true, data: { reference: initialized.reference, authorization_url: "https://checkout.paystack.com/test" } });
    }
    checks++;
    return Response.json({ status: true, data: { domain: "test", reference: initialized.reference, currency: "NGN",
      amount: initialized.amount, metadata: initialized.metadata, customer: { email: initialized.email }, status: "success" } });
  } });
  const { call, base, buyer, tables, productIds: [product] } = await setup(t, gateway);
  await call(shop + "/cart", buyer, "POST", cart(product, "gateway-cart-mutation"));
  const quote = await call(shop + "/quote", buyer, "POST", quoteBody);
  const order = await call(shop + "/orders", buyer, "POST", { ...quoteBody, quoteKey: quote.quoteKey, key: "gateway-checkout-key" });
  const path = shop + "/orders/" + order._id;
  await tables.products.updateOne({ _id: product }, { $set: { priceKobo: 100001 } });
  assert.equal((await call(path + "/pay", buyer, "POST", {}, 409)).code, "CART_CHANGED");
  assert.equal(initialized, undefined);
  await tables.products.updateOne({ _id: product }, { $set: { priceKobo: 100000 } });
  assert.equal((await call(path + "/pay", buyer, "POST", {})).paymentStatus, "pending");
  await call(path + "/cancel", buyer, "POST", {}, 409);
  const event = JSON.stringify({ event: "charge.success", data: { reference: initialized.reference, amount: 1 } });
  const signature = createHmac("sha512", testKey).update(event).digest("hex");
  const post = sig => fetch(base + shop + "/payment/webhook", { method: "POST", body: event,
    headers: { "Content-Type": "application/json", "x-paystack-signature": sig } });
  assert.equal((await post("00".repeat(64))).status, 401);
  const [webhook, updated] = await Promise.all([post(signature), call(path + "/verify", buyer, "POST", {})]);
  assert.equal(webhook.status, 200);
  assert.equal(updated.paymentStatus, "paid");
  const beforeReplay = checks;
  assert.equal((await post(signature)).status, 200);
  assert.equal(checks, beforeReplay);
  assert.equal((await tables.products.findOne({ _id: product })).stock, 2);
  assert.equal((await call(shop + "/cart", buyer)).count, 0);
});

test("a lost initialization response keeps one reference and recovers without starting another payment", async t => {
  let initialized;
  let attempts = 0;
  const gateway = createShoppingPayment({ key: testKey, request: async (_url, request) => {
    if (request.method === "POST") {
      attempts++;
      initialized = JSON.parse(request.body);
      throw new Error("Simulated lost response");
    }
    return Response.json({ status: true, data: { domain: "test", reference: initialized.reference, currency: "NGN",
      amount: initialized.amount, metadata: initialized.metadata, customer: { email: initialized.email }, status: "success" } });
  } });
  const { call, buyer, productIds: [product] } = await setup(t, gateway);
  await call(shop + "/cart", buyer, "POST", cart(product, "recovery-cart-mutation"));
  const quote = await call(shop + "/quote", buyer, "POST", quoteBody);
  const order = await call(shop + "/orders", buyer, "POST", { ...quoteBody, quoteKey: quote.quoteKey, key: "recovery-order-key" });
  const path = shop + "/orders/" + order._id;
  assert.equal((await call(path + "/pay", buyer, "POST", {}, 503)).code, "PAYMENT_UNCERTAIN");
  const pending = await call(path + "/pay", buyer, "POST", {});
  assert.equal(pending.paymentCanCancel, false);
  assert.equal(pending.paymentReference, order.paymentReference);
  assert.equal(attempts, 1);
  assert.equal((await call(path + "/verify", buyer, "POST", {})).paymentStatus, "paid");
});

test("operator release requires the original reference, an inactive provider state and a recorded ticket", async t => {
  let transaction;
  let status = "ongoing";
  const gateway = createShoppingPayment({ key: testKey, request: async (_url, request) => {
    if (request.method === "POST") {
      transaction = JSON.parse(request.body);
      throw new Error("Lost response");
    }
    return Response.json({ status: true, data: { domain: "test", reference: transaction.reference, currency: "NGN",
      amount: transaction.amount, metadata: transaction.metadata, customer: { email: transaction.email }, status } });
  } });
  const { call, buyer, tables, shopping, productIds: [product] } = await setup(t, gateway);
  await call(shop + "/cart", buyer, "POST", cart(product, "operator-cart-mutation"));
  const quote = await call(shop + "/quote", buyer, "POST", quoteBody);
  const order = await call(shop + "/orders", buyer, "POST", { ...quoteBody, quoteKey: quote.quoteKey, key: "operator-checkout" });
  await call(shop + "/orders/" + order._id + "/pay", buyer, "POST", {}, 503);
  const id = new ObjectId(order._id);
  const recovery = { id, reference: order.paymentReference, ticket: "test-ticket-42" };
  await assert.rejects(shopping.reconcile({ ...recovery, reference: "different" }), { code: "INVALID_SHOPPING" });
  await assert.rejects(shopping.reconcile(recovery), { code: "PAYMENT_PENDING" });
  assert.equal((await tables.products.findOne({ _id: product })).stock, 2);
  status = "abandoned";
  assert.equal((await shopping.reconcile({ id })).paymentStatus, "pending");
  assert.equal((await shopping.reconcile(recovery)).paymentStatus, "cancelled");
  assert.equal((await tables.orders.findOne({ _id: id })).reconciliation.ticket, recovery.ticket);
  assert.equal((await tables.products.findOne({ _id: product })).stock, 3);
  await shopping.reconcile(recovery);
  assert.equal((await tables.products.findOne({ _id: product })).stock, 3);
});
