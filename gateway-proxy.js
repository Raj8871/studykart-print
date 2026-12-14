const crypto = require('crypto');
const express = require('express');

/**
 * Verifies Razorpay Webhook HMAC-SHA256 signature against the raw request body.
 */
function verifyWebhookSignature(rawBody, signature, webhookSecret) {
  if (!rawBody || !signature || !webhookSecret) return false;
  const expected = crypto
    .createHmac('sha256', String(webhookSecret))
    .update(rawBody)
    .digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(String(signature).trim(), 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Executes an outbound HTTP request with timeout, retry headers, and transient error retries.
 */
async function fetchWithRetry(
  url,
  options = {},
  { timeoutMs = 10000, maxRetries = 2, idempotencyKey = '' } = {}
) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      const headers = {
        ...(options.headers || {}),
        'x-gateway-retry': String(attempt - 1),
        'x-gateway-attempt': `${attempt}/${maxRetries + 1}`,
        ...(idempotencyKey ? { 'x-idempotency-key': idempotencyKey } : {}),
      };
      const signal =
        typeof AbortSignal !== 'undefined' && AbortSignal.timeout
          ? AbortSignal.timeout(timeoutMs)
          : undefined;
      const res = await fetch(url, { ...options, headers, signal });
      // Retry only on 429 or 5xx transient upstream errors
      if ((res.status === 429 || res.status >= 500) && attempt <= maxRetries) {
        await new Promise((r) => setTimeout(r, 150 * attempt));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt <= maxRetries) {
        await new Promise((r) => setTimeout(r, 150 * attempt));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr || new Error('Gateway outbound request failed');
}

/**
 * Centralized Multi-Tenant API Gateway & Razorpay Proxy Router.
 */
function createGatewayRouter({
  accessStore = null,
  getAppConfig = () => ({}),
  formatRazorpayOrderError = null,
  onWebhookPrintTrigger = null,
} = {}) {
  const router = express.Router();

  // Track tenant SSE streams: Map<tenantId, Set<res>>
  const tenantStreams = new Map();
  // Map Razorpay orderId -> { tenantId, jobId, createdAt } for webhook routing
  const orderTenantMap = new Map();

  function registerTenantStream(tenantId, res) {
    const key = String(tenantId);
    if (!tenantStreams.has(key)) tenantStreams.set(key, new Set());
    tenantStreams.get(key).add(res);
  }

  function unregisterTenantStream(tenantId, res) {
    const key = String(tenantId);
    const set = tenantStreams.get(key);
    if (!set) return;
    set.delete(res);
    if (set.size === 0) tenantStreams.delete(key);
  }

  function dispatchToTenant(tenantId, event, payload) {
    const key = String(tenantId || '');
    const set = tenantStreams.get(key);
    if (!set || set.size === 0) return 0;
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    let delivered = 0;
    for (const res of set) {
      try {
        res.write(frame);
        delivered += 1;
      } catch {
        // Ignore broken SSE socket
      }
    }
    return delivered;
  }

  /**
   * Authenticates a shop client via `x-tenant-id` + API token (`Authorization: Bearer` or `x-tenant-token`).
   */
  function authenticateTenant(req, res, next) {
    const tenantId = String(req.get('x-tenant-id') || req.query.tenant_id || '').trim();
    const authHdr = String(req.get('authorization') || '');
    const bearerToken = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
    const token = bearerToken || String(req.get('x-tenant-token') || req.query.token || '').trim();

    if (!tenantId || !token) {
      return res.status(401).json({ error: 'Missing tenant_id or API token.' });
    }

    let account = null;
    if (accessStore) {
      const list = accessStore.listAccounts ? accessStore.listAccounts() : [];
      account =
        accessStore.getAccountById?.(tenantId) ||
        list.find((a) => a.id === tenantId || a.username === tenantId.toLowerCase()) ||
        null;
      if (!account) {
        return res.status(403).json({ error: 'Unknown tenant_id.' });
      }
      if (account.status !== 'active') {
        return res.status(403).json({ error: 'Your account has been suspended. Please contact admin.' });
      }
      const validTokens = [account.shopQrToken, account.apiToken, process.env.GATEWAY_MASTER_TOKEN].filter(Boolean);
      if (!validTokens.includes(token)) {
        return res.status(401).json({ error: 'Invalid tenant API token.' });
      }
    } else {
      const masterToken = process.env.GATEWAY_MASTER_TOKEN || getAppConfig()?.gatewayMasterToken || '';
      if (!masterToken || token !== masterToken) {
        return res.status(401).json({ error: 'Invalid tenant API token.' });
      }
    }

    req.tenantId = account?.id || tenantId;
    req.tenantAccount = account;
    next();
  }

  // Raw body parser specifically for Razorpay signed webhook verification
  router.post(
    '/razorpay/webhook',
    express.raw({ type: 'application/json', limit: '2mb' }),
    (req, res) => {
      const cfg = getAppConfig ? getAppConfig() : {};
      const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET || cfg.razorpayWebhookSecret || '';
      const signature = req.get('x-razorpay-signature') || '';
      const rawBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.from(JSON.stringify(req.body || {}));

      if (!webhookSecret) {
        return res.status(503).json({ error: 'Razorpay webhook secret is not configured on central server.' });
      }
      if (!verifyWebhookSignature(rawBuf, signature, webhookSecret)) {
        return res.status(401).json({ error: 'Invalid Razorpay webhook signature.' });
      }

      let eventPayload = {};
      try {
        eventPayload = JSON.parse(rawBuf.toString('utf8'));
      } catch {
        return res.status(400).json({ error: 'Invalid webhook JSON payload.' });
      }

      const entity =
        eventPayload?.payload?.payment?.entity ||
        eventPayload?.payload?.order?.entity ||
        {};
      const orderId = entity.order_id || entity.id || '';
      const paymentId = eventPayload?.payload?.payment?.entity?.id || '';
      const notes = entity.notes || {};
      const mapped = orderId ? orderTenantMap.get(orderId) : null;
      const tenantId = notes.tenant_id || mapped?.tenantId || '';
      const jobId = notes.jobId || mapped?.jobId || '';

      const triggerPayload = {
        event: eventPayload.event || 'payment.captured',
        tenantId,
        jobId,
        orderId,
        paymentId,
        amountPaise: entity.amount || 0,
        status: entity.status || 'captured',
        receivedAt: new Date().toISOString(),
      };

      const delivered = tenantId ? dispatchToTenant(tenantId, 'gateway_print_trigger', triggerPayload) : 0;
      if (onWebhookPrintTrigger) {
        try {
          onWebhookPrintTrigger(triggerPayload);
        } catch {}
      }

      return res.json({ ok: true, tenantId: tenantId || null, jobId: jobId || null, delivered });
    }
  );

  // JSON parser for authenticated shop proxy calls
  router.use(express.json({ limit: '1mb' }));

  // SSE stream for specific client shop to receive real-time print triggers from central webhooks
  router.get('/stream', authenticateTenant, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    registerTenantStream(req.tenantId, res);
    res.write(
      `event: gateway_connected\ndata: ${JSON.stringify({
        tenantId: req.tenantId,
        timestamp: new Date().toISOString(),
      })}\n\n`
    );

    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {}
    }, 25000);
    ping.unref();

    req.on('close', () => {
      clearInterval(ping);
      unregisterTenantStream(req.tenantId, res);
    });
  });

  // Centralized outbound Razorpay Order creation proxy
  router.post('/razorpay/orders', authenticateTenant, async (req, res) => {
    const cfg = getAppConfig ? getAppConfig() : {};
    const accSettings = req.tenantAccount?.settings || {};
    const keyId =
      req.body?.keyId ||
      accSettings.razorpayKeyId ||
      process.env.RAZORPAY_KEY_ID ||
      cfg.razorpayKeyId ||
      '';
    const keySecret =
      req.body?.keySecret ||
      accSettings.razorpayKeySecret ||
      process.env.RAZORPAY_KEY_SECRET ||
      cfg.razorpayKeySecret ||
      '';

    if (!keyId || !keySecret) {
      return res.status(400).json({ error: 'Razorpay credentials are not configured for this tenant.' });
    }

    const amountPaise = Math.max(100, Math.round(Number(req.body?.amountPaise) || 0));
    const currency = String(req.body?.currency || 'INR').slice(0, 8);
    const receipt = String(req.body?.receipt || `gw_${req.tenantId.slice(0, 8)}_${Date.now()}`).slice(0, 40);
    const jobId = String(req.body?.jobId || '');
    const idempotencyKey = String(req.get('x-idempotency-key') || `${req.tenantId}:${jobId || receipt}`);
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');

    try {
      const rzpRes = await fetchWithRetry(
        'https://api.razorpay.com/v1/orders',
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: amountPaise,
            currency,
            receipt,
            notes: {
              ...(req.body?.notes || {}),
              tenant_id: req.tenantId,
              ...(jobId ? { jobId } : {}),
            },
          }),
        },
        { timeoutMs: 10000, maxRetries: 2, idempotencyKey }
      );
      const orderData = await rzpRes.json().catch(() => ({}));
      if (!rzpRes.ok) {
        const msg = formatRazorpayOrderError
          ? formatRazorpayOrderError(rzpRes.status, orderData)
          : orderData?.error?.description || 'Failed to create Razorpay order';
        return res.status(rzpRes.status >= 400 && rzpRes.status < 500 ? rzpRes.status : 502).json({ error: msg });
      }
      if (orderData.id) {
        orderTenantMap.set(orderData.id, {
          tenantId: req.tenantId,
          jobId,
          createdAt: Date.now(),
        });
      }
      res.setHeader('x-gateway-proxied', 'true');
      return res.json({
        orderId: orderData.id,
        amountPaise: orderData.amount,
        currency: orderData.currency || currency,
        keyId,
        tenantId: req.tenantId,
      });
    } catch (err) {
      return res.status(504).json({
        error: `Gateway timeout/network error reaching Razorpay: ${err?.message || 'Unknown error'}`,
      });
    }
  });

  // Diagnostic endpoint to observe the Central Server's current outbound egress IP
  router.get('/egress-ip', async (_req, res) => {
    try {
      const r = await fetchWithRetry('https://api.ipify.org?format=json', {}, { timeoutMs: 6000, maxRetries: 1 });
      const data = await r.json();
      return res.json({
        egressIp: data.ip || null,
        staticIpEnabled: process.env.RAILWAY_STATIC_OUTBOUND_IP === 'true',
        proxyUrlConfigured: Boolean(process.env.RAZORPAY_OUTBOUND_PROXY_URL),
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      return res.status(502).json({ error: err?.message || 'Unable to resolve egress IP' });
    }
  });

  return {
    router,
    dispatchToTenant,
    registerOrderTenant: (orderId, tenantId, jobId = '') => {
      if (orderId && tenantId) orderTenantMap.set(orderId, { tenantId: String(tenantId), jobId, createdAt: Date.now() });
    },
    getOrderTenant: (orderId) => orderTenantMap.get(orderId) || null,
  };
}

module.exports = {
  createGatewayRouter,
  verifyWebhookSignature,
  fetchWithRetry,
};
