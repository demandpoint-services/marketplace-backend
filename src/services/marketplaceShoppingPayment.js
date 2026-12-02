const { createHmac, timingSafeEqual } = require("node:crypto");
const { failure } = require("./marketplaceStagingChat");

const callback = "https://marketplace-integration-staging.onrender.com/api/shopping/payment/return";
const unavailable = () => failure(503, "PAYMENT_UNCERTAIN", "Check payment status before trying again.");

function createShoppingPayment({ key, webhookSecret, request = fetch } = {}) {
  if (webhookSecret && (!key || webhookSecret !== webhookSecret.trim() || webhookSecret.length < 16 || /^sk_live_/i.test(webhookSecret))) {
    throw new Error("An explicit Paystack test webhook secret and test API key are required.");
  }
  if (!key) return {
    mode: "simulation",
    initialize: async () => null,
    verify: async () => null,
  };
  if (!/^sk_test_[a-zA-Z0-9]+$/.test(key)) throw new Error("A Paystack test key is required.");
  async function call(path, body) {
    try {
      const response = await request("https://api.paystack.co" + path, {
        method: body ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { Authorization: "Bearer " + key, ...(body && { "Content-Type": "application/json" }) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const payload = await response.json();
      if (!body && response.status === 404 && payload.status === false) {
        throw failure(503, "PAYMENT_REFERENCE_NOT_FOUND", "The payment reference could not be verified.");
      }
      if (!response.ok || payload.status !== true || !payload.data) throw unavailable();
      return payload.data;
    } catch (error) {
      if (error.code === "PAYMENT_REFERENCE_NOT_FOUND") throw error;
      throw unavailable();
    }
  }
  return {
    mode: "paystack_test",
    async initialize(order) {
      const data = await call("/transaction/initialize", {
        email: order.email, amount: order.totalKobo, currency: "NGN", reference: order.paymentReference,
        callback_url: callback + "?order=" + String(order._id),
        metadata: { orderId: String(order._id), customerId: String(order.customer) },
      });
      let url;
      try { url = new URL(data.authorization_url); } catch { throw unavailable(); }
      if (data.reference !== order.paymentReference || url.origin !== "https://checkout.paystack.com" ||
          url.username || url.password) throw unavailable();
      return url.href;
    },
    verify: ref => call("/transaction/verify/" + encodeURIComponent(ref)),
    validSignature(raw, signature) {
      return Buffer.isBuffer(raw) && typeof signature === "string" && /^[a-f0-9]{128}$/i.test(signature) &&
        timingSafeEqual(Buffer.from(signature, "hex"), createHmac("sha512", webhookSecret || key).update(raw).digest());
    },
  };
}

function paymentResult(data, order) {
  if (!data) return "pending";
  let metadata = data.metadata;
  if (typeof metadata === "string") {
    try { metadata = JSON.parse(metadata); } catch { throw unavailable(); }
  }
  if (data.domain !== "test" || data.reference !== order.paymentReference || data.currency !== "NGN" ||
      data.amount !== order.totalKobo || metadata?.orderId !== String(order._id) ||
      metadata?.customerId !== String(order.customer) || data.customer?.email?.toLowerCase() !== order.email.toLowerCase()) {
    throw unavailable();
  }
  return ["success", "failed"].includes(data.status) ? data.status : "pending";
}

module.exports = { createShoppingPayment, paymentResult };
