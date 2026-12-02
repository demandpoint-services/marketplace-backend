const { createHash, randomUUID } = require("node:crypto");
const { ObjectId } = require("mongodb");
const { failure, objectId } = require("./marketplaceStagingChat");
const { calculateShippingQuote } = require("./logistics/providers/mockLogisticsProvider");
const { paymentResult } = require("./marketplaceShoppingPayment");

const scope = { shoppingFixture: "stage-3-v1" };
const prefix = "marketplace_shopping_";
const categories = ["fashion", "furniture", "electronics", "handmade", "art", "beauty", "home", "other"];
const transitions = { pending: "processing", processing: "shipped", shipped: "delivered" };
const filters = ["pending_payment", "paid", "processing", "partially_shipped", "shipped", "delivered", "cancelled"];
const hash = data => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const reject = (code, message, status = 409) => { throw failure(status, code, message); };
const missing = () => reject("NOT_FOUND", "This shopping item is unavailable.", 404);
const invalid = () => reject("INVALID_SHOPPING", "Check the shopping details.", 400);
const text = (value, max, required = true) => {
  const result = typeof value === "string" ? value.trim() : "";
  if ((required && !result) || result.length > max) invalid();
  return result;
};
const integer = (value, min, max) => {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < min || number > max) invalid();
  return number;
};
const customerOnly = user => { if (user.role !== "client") reject("CLIENT_REQUIRED", "A client account is required.", 403); };
const shoppingCollections = db => Object.fromEntries(["users", "products", "vendors", "carts", "cart_mutations", "orders"]
  .map(name => [name, db.collection(prefix + name)]));

async function shoppingIndexes(db) {
  const { users, products, vendors, carts, cart_mutations, orders } = shoppingCollections(db);
  await users.createIndex({ email: 1 }, { unique: true });
  await products.createIndex({ shoppingFixture: 1, status: 1, vendor: 1 });
  await vendors.createIndex({ user: 1 }, { unique: true });
  await carts.createIndex({ customer: 1 }, { unique: true });
  await cart_mutations.createIndex({ customer: 1, key: 1 }, { unique: true });
  await orders.createIndex({ customer: 1, createdAt: -1 });
  await orders.createIndex({ customer: 1, checkoutKey: 1 }, { unique: true });
  await orders.createIndex({ customer: 1, openPayment: 1 }, {
    unique: true, partialFilterExpression: { openPayment: true },
  });
  await orders.createIndex({ paymentReference: 1 }, { unique: true });
  await orders.createIndex({ openPayment: 1, reservationExpiresAt: 1 });
  await orders.createIndex({ "shipments.vendorId": 1, paymentStatus: 1, createdAt: -1 });
}

function shippingAddress(body = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) invalid();
  return { recipientName: text(body.recipientName, 120), phone: text(body.phone, 40),
    address: text(body.address, 500), city: text(body.city, 100), state: text(body.state, 100),
    deliveryNotes: text(body.deliveryNotes, 500, false), country: "Nigeria" };
}

function createMarketplaceShopping(db, mongo, payment, notice) {
  const { users, products, vendors, carts, cart_mutations, orders } = shoppingCollections(db);
  const transaction = work => mongo.withSession(session => session.withTransaction(() => work(session), {
    readConcern: { level: "snapshot" }, writeConcern: { w: "majority" },
  }));
  const productQuery = { ...scope, status: "active", hidden: { $ne: true } };
  async function eligibleVendors(session) {
    const accounts = await users.find({ ...scope, role: "vendor",
      isSuspended: { $ne: true }, isVerified: true, profileCompleted: true }, { session }).toArray();
    return vendors.find({ ...scope, active: true, user: { $in: accounts.map(row => row._id) } }, { session }).toArray();
  }
  function publicProduct(row, vendor) {
    return { _id: row._id, title: row.title, description: row.description, category: row.category, images: row.images,
      priceKobo: row.priceKobo, stock: row.stock, isAvailable: row.stock > 0,
      vendor: { _id: vendor._id, storeName: vendor.storeName } };
  }
  async function cartData(user, session) {
    const cart = await carts.findOne({ ...scope, customer: user._id }, { session });
    return cart ?? { lines: [] };
  }
  async function snapshot(cart, session) {
    const active = await eligibleVendors(session);
    const vendorMap = new Map(active.map(vendor => [String(vendor._id), vendor]));
    const rows = await products.find({ ...scope, _id: { $in: cart.lines.map(line => line.productId) } }, { session }).toArray();
    const map = new Map(rows.map(row => [String(row._id), row]));
    return cart.lines.map(line => {
      const row = map.get(String(line.productId));
      const vendor = row && vendorMap.get(String(row.vendor));
      const available = !!(row && vendor && row.status === "active" && !row.hidden && row.stock >= line.quantity);
      return { ...line, title: row?.title ?? "Unavailable product", image: row?.images?.[0]?.url,
        stock: vendor && row.status === "active" && !row.hidden ? row.stock : 0, available, priceKobo: row?.priceKobo ?? 0,
        vendorId: vendor?._id, vendorName: vendor?.storeName, origin: vendor?.pickupLocation, shipping: row?.shipping };
    });
  }
  async function cartView(user, session) {
    const items = (await snapshot(await cartData(user, session), session)).map(({ origin, shipping, version, lineage, ...line }) => line);
    return { items, count: items.reduce((sum, item) => sum + item.quantity, 0),
      subtotalKobo: items.reduce((sum, item) => sum + item.priceKobo * item.quantity, 0) };
  }
  async function quote(user, address, session) {
    const items = await snapshot(await cartData(user, session), session);
    if (!items.length || items.some(item => !item.available)) reject("CART_CHANGED", "Review stock and availability in your cart.");
    const groups = new Map();
    for (const item of items) {
      const key = String(item.vendorId);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
    }
    const shipments = [];
    for (const group of groups.values()) {
      const shipping = await calculateShippingQuote({ origin: group[0].origin, destination: address,
        items: group.map(item => ({ ...item.shipping, quantity: item.quantity })) });
      shipments.push({ vendorId: group[0].vendorId, vendorName: group[0].vendorName,
        shippingFeeKobo: shipping.shippingFeeKobo, method: "Test standard delivery", status: "pending", history: [] });
    }
    const lines = items.map(({ origin, shipping, stock, available, ...item }) => item);
    const subtotalKobo = lines.reduce((sum, item) => sum + item.priceKobo * item.quantity, 0);
    const deliveryFeeKobo = shipments.reduce((sum, row) => sum + row.shippingFeeKobo, 0);
    const totalKobo = subtotalKobo + deliveryFeeKobo;
    if (!Number.isSafeInteger(totalKobo) || totalKobo <= 0) invalid();
    const quoteKey = hash({ address, lines, shipments, totalKobo });
    return { items: lines, shipments, subtotalKobo, deliveryFeeKobo, totalKobo, quoteKey, currency: "NGN", testDelivery: true };
  }
  async function owned(id, user, session) {
    const row = await orders.findOne({ ...scope, _id: id, customer: user._id }, { session });
    if (!row) missing();
    return row;
  }
  function orderView({ email, customer, shoppingFixture, checkoutKey, quoteFingerprint, openPayment, initializationStarted, reconciliation, ...row }) {
    return { ...row, paymentCanCancel: openPayment && !initializationStarted };
  }
  async function notify(order, type, title, session, recipient = order.customer) {
    await notice({ recipient, orderId: order._id, type, title }, session);
  }
  async function settle(id, outcome, reconciliation) {
    return transaction(async session => {
      const row = await orders.findOne({ ...scope, _id: id }, { session });
      if (!row) missing();
      const result = row.paymentMode === "simulation" && row.reservationExpiresAt <= new Date() && outcome === "success"
        ? "expired" : outcome;
      if (!row.openPayment || result === "pending") return orderView(row);
      if (result === "provider_closed" && (!reconciliation || !row.initializationStarted || row.paymentMode !== "paystack_test")) {
        reject("PAYMENT_PENDING", "This payment cannot be released.");
      }
      if (result === "expired" && (row.initializationStarted || row.reservationExpiresAt > new Date())) return orderView(row);
      if (result === "cancelled" && row.initializationStarted) {
        reject("PAYMENT_PENDING", "Check the existing payment before cancelling.");
      }
      const now = new Date();
      const paid = result === "success";
      if (paid && row.paymentMode === "simulation") await checkReservation(row, session);
      if (!paid) {
        for (const line of row.items) {
          await products.updateOne({ ...scope, _id: line.productId }, { $inc: { stock: line.quantity } }, { session });
        }
      } else {
        const cart = await cartData({ _id: row.customer }, session);
        if (cart._id) {
          const purchased = new Map(row.items.map(item => [String(item.productId), item]));
          const lines = cart.lines.flatMap(line => {
            const item = purchased.get(String(line.productId));
            if (!item) return [line];
            if (item.version === line.version) return [];
            if (!item.lineage || item.lineage !== line.lineage) return [line];
            const quantity = line.quantity - item.quantity;
            return quantity > 0 ? [{ ...line, quantity, version: randomUUID() }] : [];
          });
          await carts.updateOne({ _id: cart._id }, { $set: { lines } }, { session });
        }
      }
      const status = paid ? "paid" : "cancelled";
      const next = { openPayment: false, paymentStatus: paid ? "paid" : result === "failed" ? "failed" : "cancelled",
        ...(reconciliation && { reconciliation: { ...reconciliation, recordedAt: now } }),
        status, history: [...row.history, { status, changedAt: now, actorRole: result === "cancelled" ? "client" : "system" }],
        shipments: row.shipments.map(shipment => ({ ...shipment, status: paid ? "pending" : "cancelled",
          history: [{ status: paid ? "pending" : "cancelled", changedAt: now, actorRole: "system" }] })) };
      await orders.updateOne({ _id: id }, { $set: next }, { session });
      await notify(row, paid ? "order_paid" : "order_cancelled", paid ? "Order payment confirmed" :
        result === "expired" ? "Unpaid order expired" : result === "failed" ? "Payment failed, order cancelled" : "Order cancelled", session);
      if (paid) {
        for (const shipment of row.shipments) {
          const vendor = await vendors.findOne({ ...scope, _id: shipment.vendorId }, { session });
          if (vendor) await notify(row, "order_paid", "New paid order", session, vendor.user);
        }
      }
      return orderView({ ...row, ...next });
    });
  }
  async function verify(row) {
    if (!row.openPayment || !row.initializationStarted || row.paymentMode !== "paystack_test" || payment.mode !== "paystack_test") return orderView(row);
    return settle(row._id, paymentResult(await payment.verify(row.paymentReference), row));
  }
  async function vendorIdentity(user, session) {
    if (user.role !== "vendor") missing();
    const vendor = (await eligibleVendors(session)).find(item => item.user.equals(user._id));
    if (!vendor) missing();
    return vendor;
  }
  function vendorView(row, vendor) {
    const shipments = row.shipments.filter(item => item.vendorId.equals(vendor._id));
    if (!shipments.length || row.paymentStatus !== "paid") missing();
    const items = row.items.filter(item => item.vendorId.equals(vendor._id));
    return { _id: row._id, createdAt: row.createdAt, items, shipments, paymentStatus: row.paymentStatus,
      shippingAddress: row.shippingAddress, testDelivery: true };
  }
  async function checkReservation(row, session) {
    const vendorMap = new Map((await eligibleVendors(session)).map(vendor => [String(vendor._id), vendor]));
    const current = await products.find({ ...productQuery, _id: { $in: row.items.map(item => item.productId) } }, { session }).toArray();
    const productMap = new Map(current.map(product => [String(product._id), product]));
    const changed = () => reject("CART_CHANGED", "The reserved order changed. Cancel the unpaid order and review a fresh quote.");
    for (const item of row.items) {
      const product = productMap.get(String(item.productId));
      if (!product || !product.vendor.equals(item.vendorId) || !vendorMap.has(String(item.vendorId)) ||
          product.priceKobo !== item.priceKobo) changed();
      const lock = await products.updateOne({ ...productQuery, _id: product._id, priceKobo: item.priceKobo },
        { $set: { paymentCheck: randomUUID() } }, { session });
      if (!lock.modifiedCount) changed();
    }
    for (const shipment of row.shipments) {
      const vendor = vendorMap.get(String(shipment.vendorId));
      const shipping = await calculateShippingQuote({ origin: vendor.pickupLocation, destination: row.shippingAddress,
        items: row.items.filter(item => item.vendorId.equals(shipment.vendorId)).map(item =>
          ({ ...productMap.get(String(item.productId)).shipping, quantity: item.quantity })) });
      if (shipping.shippingFeeKobo !== shipment.shippingFeeKobo) changed();
    }
  }
  return {
    findVendorUser(filter, options) { return users.findOne({ ...scope, role: "vendor", ...filter }, options); },
    async catalogue(query) {
      const active = await eligibleVendors();
      const allowed = new Map(active.map(vendor => [String(vendor._id), vendor]));
      const filter = { ...productQuery, vendor: { $in: active.map(vendor => vendor._id) } };
      if (query.vendor) filter.vendor = { $in: [objectId(query.vendor)].filter(id => allowed.has(String(id))) };
      if (query.category) {
        if (!categories.includes(query.category)) invalid();
        filter.category = query.category;
      }
      if (query.search) {
        const search = { $regex: text(query.search, 100).replace(/[.*+?^$${}()|[\]\\]/g, "\\$&"), $options: "i" };
        filter.$or = [{ title: search }, { description: search }];
      }
      if (query.minPrice !== undefined || query.maxPrice !== undefined) {
        const min = integer(query.minPrice ?? 0, 0, 1000000000);
        const max = integer(query.maxPrice ?? 1000000000, min, 1000000000);
        filter.priceKobo = { $gte: min, $lte: max };
      }
      const page = integer(query.page ?? 1, 1, 1000);
      const sort = query.sort === "price_asc" ? { priceKobo: 1, _id: 1 } :
        query.sort === "price_desc" ? { priceKobo: -1, _id: -1 } : { _id: -1 };
      const rows = await products.find(filter).sort(sort).skip((page - 1) * 24).limit(25).toArray();
      return { products: rows.slice(0, 24).map(row => publicProduct(row, allowed.get(String(row.vendor)))),
        nextPage: rows.length > 24 ? page + 1 : null };
    },
    async product(id) {
      const row = await products.findOne({ ...productQuery, _id: id });
      const vendor = row && (await eligibleVendors()).find(vendor => vendor._id.equals(row.vendor));
      if (!vendor) missing();
      return publicProduct(row, vendor);
    },
    cart(user) { customerOnly(user); return cartView(user); },
    async mutateCart(user, body) {
      customerOnly(user);
      const key = text(body.key, 80);
      if (!/^[a-zA-Z0-9-]{16,80}$/.test(key) || !["add", "set", "clear"].includes(body.action)) invalid();
      const productId = body.action === "clear" ? null : objectId(body.productId);
      const quantity = body.action === "clear" ? 0 : integer(body.quantity, body.action === "add" ? 1 : 0, 99);
      const digest = hash([body.action, productId, quantity]);
      const identity = { ...scope, customer: user._id, key };
      async function write(session) {
        const replay = await cart_mutations.findOne(identity, { session });
        if (replay) {
          if (replay.digest !== digest) reject("MUTATION_CONFLICT", "This cart update conflicts with an earlier update.");
          return;
        }
        const cart = await cartData(user, session);
        let lines = [];
        if (productId) {
          const current = cart.lines.find(line => line.productId.equals(productId));
          const next = quantity + (body.action === "add" ? current?.quantity ?? 0 : 0);
          lines = cart.lines.filter(line => !line.productId.equals(productId));
          if (next) {
            const [item] = await snapshot({ lines: [{ productId, quantity: next }] }, session);
            if (!item.available || next > 99 || lines.length >= 40) reject("CART_CHANGED", "This quantity is unavailable.");
            const version = randomUUID();
            lines.push({ productId, quantity: next, version,
              lineage: body.action === "add" ? current?.lineage ?? version : version });
          }
        }
        await carts.updateOne({ ...scope, customer: user._id }, { $set: { lines } }, { session, upsert: true });
        await cart_mutations.insertOne({ ...identity, digest }, { session });
      }
      try { await transaction(write); }
      catch (error) { if (error.code !== 11000) throw error; await transaction(write); }
      return cartView(user);
    },
    async quote(user, body) {
      customerOnly(user);
      return { ...await quote(user, shippingAddress(body.shippingAddress)), paymentMode: payment.mode };
    },
    async checkout(user, body) {
      customerOnly(user);
      const quoteKey = text(body.quoteKey, 64);
      const checkoutKey = text(body.key, 80);
      if (!/^[0-9a-f]{64}$/.test(quoteKey) || !/^[a-zA-Z0-9-]{16,80}$/.test(checkoutKey)) invalid();
      const address = shippingAddress(body.shippingAddress);
      const existing = { ...scope, customer: user._id, checkoutKey };
      async function create(session) {
        const prior = await orders.findOne(existing, { session });
        if (prior) {
          if (prior.quoteFingerprint !== hash([quoteKey, address])) reject("MUTATION_CONFLICT", "This checkout changed.");
          return orderView(prior);
        }
        if (await orders.findOne({ ...scope, customer: user._id, openPayment: true }, { session })) {
          reject("PAYMENT_PENDING", "Resolve your existing pending order in My orders.");
        }
        const current = await quote(user, address, session);
        if (current.quoteKey !== quoteKey) reject("CART_CHANGED", "Price, cart or delivery changed. Review a fresh quote.");
        for (const item of current.items) {
          const result = await products.updateOne({ ...productQuery, _id: item.productId, stock: { $gte: item.quantity },
            priceKobo: item.priceKobo }, { $inc: { stock: -item.quantity }, $set: { reservationTouchedAt: new Date() } }, { session });
          if (!result.modifiedCount) reject("CART_CHANGED", "Stock or pricing changed. Review a fresh quote.");
        }
        const { quoteKey: _, ...details } = current;
        const createdAt = new Date();
        const row = { ...existing, _id: new ObjectId(), ...details, shippingAddress: address,
          quoteFingerprint: hash([quoteKey, address]),
          email: user.email, status: "pending_payment", paymentStatus: "pending", openPayment: true,
          paymentMode: payment.mode, paymentReference: "dp-stage3-" + randomUUID(), createdAt,
          reservationExpiresAt: new Date(createdAt.getTime() + 30 * 60000),
          history: [{ status: "pending_payment", changedAt: createdAt, actorRole: "client" }] };
        await orders.insertOne(row, { session });
        await notify(row, "order_created", "Order created, awaiting payment", session);
        return orderView(row);
      }
      try { return await transaction(create); }
      catch (error) {
        if (error.code !== 11000) throw error;
        const prior = await orders.findOne(existing);
        if (prior) {
          if (prior.quoteFingerprint !== hash([quoteKey, address])) reject("MUTATION_CONFLICT", "This checkout changed.");
          return orderView(prior);
        }
        reject("PAYMENT_PENDING", "Resolve your existing pending order in My orders.");
      }
    },
    async order(user, id) {
      if (user.role !== "vendor") return orderView(await owned(id, user));
      const vendor = await vendorIdentity(user);
      const row = await orders.findOne({ ...scope, _id: id, paymentStatus: "paid", "shipments.vendorId": vendor._id });
      if (!row) missing();
      return vendorView(row, vendor);
    },
    async list(user, query) {
      const page = integer(query.page ?? 1, 1, 1000);
      const vendor = user.role === "vendor" ? await vendorIdentity(user) : undefined;
      const filter = vendor ? { ...scope, paymentStatus: "paid", "shipments.vendorId": vendor._id } :
        { ...scope, customer: user._id, ...(filters.includes(query.status) && { status: query.status }) };
      const rows = await orders.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 20).limit(21).toArray();
      return { orders: rows.slice(0, 20).map(row => vendor ? vendorView(row, vendor) : orderView(row)),
        nextPage: rows.length > 20 ? page + 1 : null };
    },
    async initialize(user, id) {
      customerOnly(user);
      const row = await transaction(async session => {
        const current = await owned(id, user, session);
        if (!current.openPayment || current.initializationStarted || current.paymentMode !== "paystack_test") return null;
        if (current.reservationExpiresAt <= new Date()) reject("CART_CHANGED", "The reservation expired. Review your cart.");
        if (payment.mode !== current.paymentMode) reject("PAYMENT_UNCERTAIN", "Payment configuration is unavailable.", 503);
        await checkReservation(current, session);
        await orders.updateOne({ _id: id }, { $set: { initializationStarted: true, initializationStartedAt: new Date() } }, { session });
        return current;
      });
      if (!row) return orderView(await owned(id, user));
      const paymentUrl = await payment.initialize(row);
      await orders.updateOne({ ...scope, _id: id }, { $set: { paymentUrl } });
      return orderView(await owned(id, user));
    },
    async verify(user, id) { customerOnly(user); return verify(await owned(id, user)); },
    async reconcile({ id, reference, ticket } = {}) {
      if (payment.mode !== "paystack_test") reject("PAYMENT_UNCERTAIN", "Paystack test configuration is required.", 503);
      if (!id) {
        return orders.find({ ...scope, openPayment: true, initializationStarted: true, paymentMode: "paystack_test" })
          .sort({ initializationStartedAt: 1, _id: 1 }).limit(50)
          .project({ paymentReference: 1, initializationStartedAt: 1, createdAt: 1, totalKobo: 1 }).toArray();
      }
      const row = await orders.findOne({ ...scope, _id: id, paymentMode: "paystack_test" });
      if (!row) missing();
      if (!ticket) {
        const result = await verify(row);
        return { _id: id, paymentStatus: result.paymentStatus, status: result.status };
      }
      if (reference !== row.paymentReference || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{5,79}$/.test(ticket)) invalid();
      // This path is CLI-only. The ticket must confirm Paystack made this exact reference permanently unpayable.
      let outcome;
      try {
        const data = await payment.verify(reference);
        outcome = paymentResult(data, row);
        if (outcome === "pending" && data?.status !== "abandoned") {
          reject("PAYMENT_PENDING", "Paystack still reports an active or unconfirmed attempt.");
        }
      }
      catch (error) { if (error.code !== "PAYMENT_REFERENCE_NOT_FOUND") throw error; }
      if (outcome === "success" || outcome === "failed") await settle(id, outcome);
      else await settle(id, "provider_closed", { reference, ticket });
      const result = await orders.findOne({ ...scope, _id: id });
      return { _id: id, paymentStatus: result.paymentStatus, status: result.status };
    },
    async cancel(user, id) {
      customerOnly(user);
      const row = await owned(id, user);
      if (!row.openPayment) return orderView(row);
      return settle(id, "cancelled");
    },
    async simulate(user, id, result) {
      customerOnly(user);
      if (payment.mode !== "simulation") missing();
      if (!["success", "failed", "pending"].includes(result)) invalid();
      const row = await owned(id, user);
      if (row.paymentMode !== "simulation") missing();
      if (row.reservationExpiresAt <= new Date()) return settle(id, "expired");
      return settle(id, result);
    },
    async releaseExpired() {
      const rows = await orders.find({ ...scope, openPayment: true, initializationStarted: { $ne: true },
        reservationExpiresAt: { $lte: new Date() } }).sort({ reservationExpiresAt: 1 }).limit(25).toArray();
      for (const row of rows) await settle(row._id, "expired");
    },
    async webhook(raw, signature) {
      if (!payment.validSignature?.(raw, signature)) reject("INVALID_SIGNATURE", "Invalid webhook signature.", 401);
      let event;
      try { event = JSON.parse(raw); } catch { invalid(); }
      const reference = event?.data?.reference;
      if (event?.event !== "charge.success" || typeof reference !== "string" || !/^dp-stage3-[a-f0-9-]{36}$/.test(reference)) return;
      const row = await orders.findOne({ ...scope, paymentReference: reference });
      if (row) await verify(row);
    },
    async advance(user, id, status) {
      return transaction(async session => {
        const vendor = await vendorIdentity(user, session);
        const row = await orders.findOne({ ...scope, _id: id, paymentStatus: "paid", "shipments.vendorId": vendor._id }, { session });
        if (!row) missing();
        const shipment = row.shipments.find(item => item.vendorId.equals(vendor._id));
        if (shipment.status === status) return vendorView(row, vendor);
        if (transitions[shipment.status] !== status) reject("INVALID_TRANSITION", "This shipment cannot move to that state.");
        const changedAt = new Date();
        shipment.status = status;
        shipment.history.push({ status, changedAt, actorRole: "vendor" });
        const states = row.shipments.map(item => item.status);
        const overall = states.every(value => value === "delivered") ? "delivered" :
          states.every(value => ["shipped", "delivered"].includes(value)) ? "shipped" :
            states.some(value => ["shipped", "delivered"].includes(value)) ? "partially_shipped" : "processing";
        const history = overall === row.status ? row.history : [...row.history, { status: overall, changedAt, actorRole: "vendor" }];
        await orders.updateOne({ _id: id }, { $set: { shipments: row.shipments, history, status: overall } }, { session });
        await notify(row, "order_" + status, "Test shipment " + status, session);
        return vendorView(row, vendor);
      });
    },
  };
}

module.exports = { createMarketplaceShopping, shoppingCollections, shoppingIndexes, scope };
