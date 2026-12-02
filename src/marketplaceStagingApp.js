const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { randomBytes } = require("node:crypto");
const { join } = require("node:path");
const { DATABASE } = require("./config/marketplaceStaging");
const { ChatError, failure, objectId } = require("./services/marketplaceStagingChat");

const issuer = "demandpoint-marketplace-integration-staging";
const audience = "demandpoint-marketplace-chat-staging";
const emailPattern = /^(?:chat-(client|artisan|unrelated|suspended)|shop-vendor-[12])@demandpoint\.test$/;
const stagesRole = user => ["client", "artisan", "vendor"].includes(user.role);
const synthetic = { marketplaceChatFixture: "stage-1b-v1" };

function limiter({ max, interval, capacity = 2048, clock = Date.now }) {
  const entries = new Map();
  return function consume(key) {
    const now = clock();
    let entry = entries.get(key);
    if (!entry || entry.until <= now) {
      if (entries.size >= capacity) {
        for (const [id, record] of entries) if (record.until <= now) entries.delete(id);
        if (entries.size >= capacity && !entries.has(key)) return Math.ceil(interval / 1000);
      }
      entry = { until: now + interval, hits: 0 };
      entries.set(key, entry);
    }
    if (entry.hits >= max) return Math.ceil((entry.until - now) / 1000);
    entry.hits++;
    return 0;
  };
}

function enforceLimit(res, remaining) {
  if (!remaining) return;
  res.set("Retry-After", String(remaining));
  throw failure(429, "RATE_LIMITED", "Try again later.");
}

function safeUser({ _id, name, email, profileImage, role, isVerified, isSuspended, profileCompleted }) {
  return { _id, name, email, profileImage, role, isVerified, isSuspended, profileCompleted };
}

function createMarketplaceStagingApp({ users, chat, services, shopping, secret, clock, trustProxy = false }) {
  const app = express();
  const dummyHash = bcrypt.hashSync(randomBytes(24).toString("hex"), 10);
  const loginLimit = limiter({ max: 10, interval: 60000, clock });
  const accountLimit = limiter({ max: 20, interval: 60000, clock, capacity: 8 });
  const sendLimit = limiter({ max: 40, interval: 60000, clock });
  const shoppingLimit = limiter({ max: 45, interval: 60000, clock });
  const catalogueLimit = limiter({ max: 120, interval: 60000, clock });
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);
  app.get("/", (_req, res) => res.json({ service: issuer, database: DATABASE, status: "ok" }));
  app.use("/api", (_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  if (shopping) {
    app.post("/api/shopping/payment/webhook", express.raw({ type: "application/json", limit: "32kb", inflate: false }), async (req, res) => {
      enforceLimit(res, catalogueLimit(req.ip ?? "unknown"));
      await shopping.webhook(req.body, req.get("x-paystack-signature"));
      res.sendStatus(200);
    });
  }
  app.use("/api", express.json({ limit: "12kb" }));

  app.post("/api/auth/login", async (req, res) => {
    enforceLimit(res, loginLimit(req.ip ?? "unknown"));
    const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
    const password = req.body?.password;
    if (emailPattern.test(email)) enforceLimit(res, accountLimit(email));
    const user = emailPattern.test(email) ? (email.startsWith("shop-vendor-") ? await shopping?.findVendorUser({ email }) :
      await users.findOne({ ...synthetic, email })) : null;
    const valid = typeof password === "string" && password.length <= 72 && password.length > 0 &&
      await bcrypt.compare(password, user?.password ?? dummyHash);
    if (!valid || !user || user.isSuspended || !user.profileCompleted || !user.isVerified ||
        !stagesRole(user) || (user.role === "vendor" && !shopping)) {
      throw failure(401, "INVALID_CREDENTIALS", "Invalid email or password.");
    }
    const token = jwt.sign({ id: String(user._id) }, secret, { algorithm: "HS256", issuer, audience, expiresIn: "1h" });
    res.json({ success: true, token, user: safeUser(user) });
  });

  async function protect(req, _res, next) {
    let id;
    try {
      const header = /^Bearer ([\w.-]{1,2048})$/.exec(req.get("authorization") ?? "");
      if (!header) throw new Error();
      const claims = jwt.verify(header[1], secret, { algorithms: ["HS256"], issuer, audience, maxAge: "1h" });
      if (!Number.isSafeInteger(claims.exp)) throw new Error();
      id = objectId(claims.id);
    } catch {
      throw failure(401, "INVALID_SESSION", "Sign in to marketplace staging.");
    }
    const safe = { projection: { password: 0 } };
    const user = await users.findOne({ ...synthetic, _id: id }, safe) ??
      await shopping?.findVendorUser({ _id: id }, safe);
    if (!user || !emailPattern.test(user.email) || !user.isVerified || !user.profileCompleted ||
        !stagesRole(user) || (user.role === "vendor" && !shopping)) throw failure(401, "INVALID_SESSION", "Sign in to marketplace staging.");
    if (user.isSuspended) throw failure(403, "ACCOUNT_SUSPENDED", "This account is suspended.");
    req.user = user;
    next();
  }

  app.get("/api/users/me", protect, (req, res) => res.json(safeUser(req.user)));
  if (shopping) {
    const shop = express.Router();
    const get = work => async (req, res) => {
      enforceLimit(res, catalogueLimit(req.user?._id?.toString() ?? req.ip ?? "unknown"));
      res.json(await work(req));
    };
    const post = work => async (req, res) => {
      enforceLimit(res, shoppingLimit(String(req.user._id)));
      res.json(await work(req));
    };
    const orderId = req => objectId(req.params.id);
    shop.use("/fixture-media", express.static(join(__dirname, "../assets/shopping-fixtures"), { index: false, redirect: false }));
    shop.get("/products", get(req => shopping.catalogue(req.query)));
    shop.get("/products/:id", get(req => shopping.product(orderId(req))));
    shop.get("/payment/return", (req, res) => {
      const order = typeof req.query.order === "string" && /^[a-f0-9]{24}$/.test(req.query.order) ? "/" + req.query.order : "";
      res.type("html").send('<!doctype html><meta name="viewport" content="width=device-width"><title>Return to DemandPoint</title><h1>Return to DemandPoint</h1><p>Open the order and check payment status.</p><a href="marketplacemobile://orders' + order + '">Open DemandPoint</a>');
    });
    shop.get("/cart", protect, get(req => shopping.cart(req.user)));
    shop.post("/cart", protect, post(req => shopping.mutateCart(req.user, req.body ?? {})));
    shop.post("/quote", protect, post(req => shopping.quote(req.user, req.body ?? {})));
    shop.get("/orders", protect, get(req => shopping.list(req.user, req.query)));
    shop.post("/orders", protect, post(req => shopping.checkout(req.user, req.body ?? {})));
    shop.get("/orders/:id", protect, get(req => shopping.order(req.user, orderId(req))));
    shop.post("/orders/:id/pay", protect, post(req => shopping.initialize(req.user, orderId(req))));
    shop.post("/orders/:id/verify", protect, post(req => shopping.verify(req.user, orderId(req))));
    shop.post("/orders/:id/cancel", protect, post(req => shopping.cancel(req.user, orderId(req))));
    shop.post("/orders/:id/simulate", protect, post(req => shopping.simulate(req.user, orderId(req), req.body?.outcome)));
    shop.patch("/orders/:id/shipment", protect, post(req => shopping.advance(req.user, orderId(req), req.body?.status)));
    app.use("/api/shopping", shop);
  }
  const api = express.Router();
  api.get("/conversations", protect, async (req, res) => res.json({ success: true, ...await chat.list(req.user._id) }));
  api.get("/unread-count", protect, async (req, res) => res.json({ success: true, unreadCount: await chat.unread(req.user._id) }));
  api.get("/conversations/:id", protect, async (req, res) =>
    res.json({ success: true, conversation: await chat.detail(objectId(req.params.id), req.user._id) }));
  api.get("/conversations/:id/messages", protect, async (req, res) =>
    res.json({ success: true, ...await chat.history(objectId(req.params.id), req.user._id, req.query) }));
  api.post("/conversations/:id/messages", protect, async (req, res) => {
    enforceLimit(res, sendLimit(String(req.user._id)));
    const result = await chat.send(objectId(req.params.id), req.user._id, req.body);
    res.status(result.replayed ? 200 : 201).json({ success: true, ...result });
  });
  api.patch("/conversations/:id/read", protect, async (req, res) => {
    const boundary = req.body?.throughMessageId;
    res.json({ success: true, ...await chat.markRead(objectId(req.params.id), req.user._id,
      boundary === undefined ? undefined : objectId(boundary)) });
  });
  api.post("/bookings/:id/conversation", protect, async (req, res) =>
    res.json({ success: true, conversation: await chat.open(objectId(req.params.id), req.user._id) }));
  app.use("/api/messages", api);
  if (services) {
    const send = handler => async (req, res) => res.json(await handler(req));
    app.get("/api/stage2", (_req, res) => res.json({ serviceMarketplace: true }));
    app.get("/api/artisans", send(() => services.catalog()));
    app.get("/api/artisans/:id", send(req => services.professional(objectId(req.params.id))));
    app.get(["/api/bookings", "/api/bookings/my"], protect, send(req => services.list(req.user, req.query.before)));
    app.get("/api/bookings/:id", protect, send(req => services.detail(objectId(req.params.id), req.user)));
    app.post("/api/bookings", protect, async (req, res) => {
      const result = await services.create(req.user, req.body ?? {});
      res.status(result.replayed ? 200 : 201).json(result);
    });
    app.patch("/api/bookings/:id/status", protect, send(req => services.update(objectId(req.params.id), req.user, req.body?.status)));
    app.post("/api/reviews", protect, send(req => services.review(objectId(req.body?.bookingId), req.user, req.body?.rating, req.body?.comment)));
    app.get(["/api/notifications", "/api/notifications/inbox"], protect, send(req => services.notifications(req.user, req.query.before)));
    app.get("/api/notifications/unread-count", protect, send(async req => ({ unreadCount: await services.unread(req.user) })));
    app.patch("/api/notifications/read-all", protect, send(async req => { await services.read(req.user); return { success: true }; }));
    app.patch("/api/notifications/:id/read", protect, send(async req => {
      await services.read(req.user, objectId(req.params.id)); return { success: true };
    }));
  }
  app.use((_req, res) => res.status(404).json({ success: false, code: "NOT_FOUND", message: "Route not found." }));
  app.use((error, _req, res, _next) => {
    if (error.type === "entity.parse.failed") return res.status(400).json({ success: false, code: "INVALID_JSON" });
    if (error.type === "entity.too.large") return res.status(413).json({ success: false, code: "PAYLOAD_TOO_LARGE" });
    if (error.type === "encoding.unsupported") return res.status(415).json({ success: false, code: "UNSUPPORTED_ENCODING" });
    if (error instanceof ChatError) {
      return res.status(error.status).json({ success: false, code: error.code, message: error.message });
    }
    return res.status(500).json({ success: false, code: "INTERNAL_ERROR", message: "Staging request failed." });
  });
  return app;
}

module.exports = { createMarketplaceStagingApp, issuer, audience, limiter, synthetic };
