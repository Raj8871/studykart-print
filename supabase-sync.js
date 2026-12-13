const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const SUPER_HEAD_ADMIN_EMAIL = 'rabbit182005@gmail.com';
const SUPER_HEAD_ADMIN_PASS = '@Rajan2005';

/**
 * Offline-first Closed-Access Account, RBAC, Global Push Sync, and Audit Log store
 * with optional real-time Supabase PostgreSQL REST sync.
 */
function createAccessAndLogStore({ dataDir, getSupabaseConfig = () => ({}) } = {}) {
  const dir = dataDir || path.join(__dirname, 'data');
  fs.mkdirSync(dir, { recursive: true });
  const accountsFile = path.join(dir, 'accounts.json');
  const logsFile = path.join(dir, 'print-logs.json');
  const heartbeatsFile = path.join(dir, 'heartbeats.json');
  const broadcastsFile = path.join(dir, 'broadcasts.json');
  const supportFile = path.join(dir, 'support.json');
  const renewalRequestsFile = path.join(dir, 'renewal_requests.json');

  const DEFAULT_MOBILE_FEATURES = {
    id_card_a4: true,
    passport_photo: true,
    image_to_pdf: true,
    smart_doc_enhancer: true,
    multi_page_nup: true,
    custom_passport_count: false,
    invoice_download: true,
  };

  function normalizeMobileFeatures(flags = {}) {
    const src = flags && typeof flags === 'object' ? flags : {};
    return {
      id_card_a4: src.id_card_a4 !== false,
      passport_photo: src.passport_photo !== false,
      image_to_pdf: src.image_to_pdf !== false,
      smart_doc_enhancer: src.smart_doc_enhancer !== false,
      multi_page_nup: src.multi_page_nup !== false,
      custom_passport_count: Boolean(src.custom_passport_count),
      invoice_download: src.invoice_download !== false,
    };
  }

  function isUuid(val) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(val || ''));
  }

  function sanitizeAccountSettings(raw = {}) {
    if (!raw || typeof raw !== 'object') return {};
    const out = { ...raw };
    if (raw.theme && typeof raw.theme === 'object') {
      out.theme = { ...raw.theme };
    }
    return out;
  }

  function hashSecret(secret) {
    return crypto.createHash('sha256').update(String(secret || '')).digest('hex');
  }

  function readJson(file, fallback) {
    try {
      if (fs.existsSync(file)) {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      }
    } catch {
      // Ignore corrupt cache and use fallback
    }
    return fallback;
  }

  function writeJson(file, value) {
    fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
  }

  function generateShopQrToken() {
    return `sk_${crypto.randomBytes(8).toString('hex')}`;
  }

  function validateShopLogo(logo) {
    if (!logo) return '';
    const str = String(logo).trim();
    if (!str) return '';
    if (!/^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(str)) {
      throw new Error('Shop Logo must be a valid PNG, JPEG, WebP, or SVG base64 data URI.');
    }
    const base64Part = str.split(',')[1] || '';
    const decodedBytes = Math.floor((base64Part.length * 3) / 4);
    if (decodedBytes > 50 * 1024) {
      throw new Error('Shop Logo exceeds the 50KB lightweight size limit.');
    }
    return str;
  }

  let accounts = readJson(accountsFile, []);
  let logs = readJson(logsFile, []);
  let heartbeats = readJson(heartbeatsFile, {});
  let broadcasts = readJson(broadcastsFile, []);
  let supportData = readJson(supportFile, { seq: 0, tickets: [], messages: [] });
  let renewalRequests = readJson(renewalRequestsFile, []);

  // Ensure every existing account has persistent shopQrToken, default pricing & mobileFeatures
  let migrated = false;
  for (const acc of accounts) {
    if (!acc.shopQrToken) {
      acc.shopQrToken = generateShopQrToken();
      migrated = true;
    }
    if (acc.rateBw === undefined) {
      acc.rateBw = 2;
      migrated = true;
    }
    if (acc.rateColor === undefined) {
      acc.rateColor = 10;
      migrated = true;
    }
    if (acc.rateDuplex === undefined) {
      acc.rateDuplex = 1.5;
      migrated = true;
    }
    if (!acc.settings || typeof acc.settings !== 'object') {
      acc.settings =
        acc.mobileFeatures?._shopSettings && typeof acc.mobileFeatures._shopSettings === 'object'
          ? sanitizeAccountSettings(acc.mobileFeatures._shopSettings)
          : {};
      migrated = true;
    }
    const normalizedMf = normalizeMobileFeatures(acc.mobileFeatures);
    if (
      !acc.mobileFeatures ||
      Object.keys(normalizedMf).some((k) => acc.mobileFeatures[k] !== normalizedMf[k]) ||
      '_shopSettings' in (acc.mobileFeatures || {})
    ) {
      acc.mobileFeatures = normalizedMf;
      migrated = true;
    }
  }
  if (migrated) writeJson(accountsFile, accounts);

  // Ensure immutable Super Head Admin account always exists and cannot be deleted/suspended
  function ensureSuperHeadAdmin() {
    let superAdmin = accounts.find((a) => a.username === SUPER_HEAD_ADMIN_EMAIL);
    const expectedHash = hashSecret(SUPER_HEAD_ADMIN_PASS);
    if (!superAdmin) {
      const nowIso = new Date().toISOString();
      superAdmin = {
        id: 'super-head-admin-root',
        username: SUPER_HEAD_ADMIN_EMAIL,
        passwordHash: expectedHash,
        role: 'head_admin',
        shopName: 'StudyKart HQ',
        brandName: 'StudyKart',
        shopLogo: '',
        shopQrToken: generateShopQrToken(),
        mobileFeatures: { ...DEFAULT_MOBILE_FEATURES },
        settings: {},
        rateBw: 2,
        rateColor: 10,
        rateDuplex: 1.5,
        protected: true,
        status: 'active',
        validUntil: '2099-12-31T23:59:59.000Z',
        creditsInr: 0,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      accounts.unshift(superAdmin);
      writeJson(accountsFile, accounts);
    } else {
      let dirty = false;
      if (!superAdmin.protected || superAdmin.status !== 'active' || superAdmin.role !== 'head_admin') {
        superAdmin.protected = true;
        superAdmin.status = 'active';
        superAdmin.role = 'head_admin';
        superAdmin.passwordHash = expectedHash;
        superAdmin.validUntil = '2099-12-31T23:59:59.000Z';
        dirty = true;
      }
      if (!superAdmin.shopQrToken) {
        superAdmin.shopQrToken = generateShopQrToken();
        dirty = true;
      }
      if (!superAdmin.mobileFeatures || typeof superAdmin.mobileFeatures !== 'object') {
        superAdmin.mobileFeatures = { ...DEFAULT_MOBILE_FEATURES };
        dirty = true;
      }
      if (!superAdmin.settings || typeof superAdmin.settings !== 'object') {
        superAdmin.settings = {};
        dirty = true;
      }
      if (dirty) writeJson(accountsFile, accounts);
    }
  }

  ensureSuperHeadAdmin();

  function getSupabaseClient() {
    const { supabaseUrl, supabaseServiceKey } = getSupabaseConfig() || {};
    if (!supabaseUrl || !supabaseServiceKey) return null;
    try {
      return createClient(supabaseUrl.replace(/\/+$/, ''), supabaseServiceKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
    } catch {
      return null;
    }
  }

  async function testSupabaseConnection() {
    const { supabaseUrl, supabaseServiceKey } = getSupabaseConfig() || {};
    if (!supabaseUrl) {
      return { ok: false, error: 'Supabase Project URL is missing.' };
    }
    if (!supabaseServiceKey) {
      return {
        ok: false,
        error: 'Service Role Key is missing. Paste your Supabase service_role key and click Save.',
      };
    }
    const client = getSupabaseClient();
    if (!client) {
      return { ok: false, error: 'Invalid Supabase Project URL format.' };
    }
    try {
      const { error } = await client.from('accounts').select('id').limit(1);
      if (error) {
        return {
          ok: false,
          error: `${error.message} (Run supabase_schema.sql in Supabase SQL Editor if tables are missing.)`,
        };
      }
      return { ok: true, message: 'Connected to Supabase (accounts, print_logs, global_config ready)!' };
    } catch (err) {
      return { ok: false, error: err?.message || 'Unable to reach Supabase.' };
    }
  }

  async function syncToSupabase(table, payload, method = 'POST', query = '') {
    const { supabaseUrl, supabaseServiceKey } = getSupabaseConfig() || {};
    if (!supabaseUrl || !supabaseServiceKey) return { ok: false, skipped: true };
    const base = supabaseUrl.replace(/\/+$/, '');
    let currentBody = payload && typeof payload === 'object' ? { ...payload } : payload;
    let currentMethod = method;
    let currentQuery = query;
    try {
      for (let attempt = 0; attempt < 6; attempt++) {
        const res = await fetch(`${base}/rest/v1/${table}${currentQuery}`, {
          method: currentMethod,
          headers: {
            apikey: supabaseServiceKey,
            Authorization: `Bearer ${supabaseServiceKey}`,
            'Content-Type': 'application/json',
            Prefer: 'resolution=merge-duplicates,return=representation',
          },
          body: currentBody ? JSON.stringify(currentBody) : undefined,
        });
        const text = await res.text();
        if (res.ok) {
          return { ok: true, data: text ? JSON.parse(text) : null };
        }
        // Gracefully strip missing schema columns (PGRST204) on older Postgres schemas and retry
        if (res.status === 400 && currentBody && typeof currentBody === 'object' && text.includes('PGRST204')) {
          const m = text.match(/Could not find the '([a-zA-Z0-9_]+)' column/);
          if (m && m[1] in currentBody) {
            delete currentBody[m[1]];
            continue;
          }
        }
        // Strip non-UUID id on UUID-keyed Supabase tables (e.g. super-head-admin-root) and retry
        if (
          res.status === 400 &&
          table === 'accounts' &&
          currentBody &&
          typeof currentBody === 'object' &&
          text.includes('22P02') &&
          'id' in currentBody &&
          !isUuid(currentBody.id)
        ) {
          delete currentBody.id;
          continue;
        }
        // Recover from username conflict when local root ID differs from remote UUID
        if (res.status === 409 && table === 'accounts' && currentMethod === 'POST' && currentBody?.username) {
          const patchCopy = { ...currentBody };
          delete patchCopy.id;
          currentBody = patchCopy;
          currentMethod = 'PATCH';
          currentQuery = `?username=eq.${encodeURIComponent(currentBody.username)}`;
          continue;
        }
        return { ok: false, status: res.status, error: text };
      }
      return { ok: false };
    } catch (err) {
      return { ok: false, error: err?.message || 'Network error' };
    }
  }

  let localAccountMutationSeq = 0;
  const localMutationSeqByUser = new Map();
  const accountSyncQueues = new Map();

  function markLocalAccountMutation(acc) {
    if (!acc) return '';
    const prevMs = Date.parse(acc.updatedAt || '') || 0;
    const nextMs = Math.max(Date.now(), prevMs + 1);
    acc.updatedAt = new Date(nextMs).toISOString();
    localAccountMutationSeq += 1;
    if (acc.username) {
      localMutationSeqByUser.set(acc.username, localAccountMutationSeq);
    }
    return acc.updatedAt;
  }

  function enqueueAccountSync(key, taskFn) {
    const cleanKey = String(key || 'global');
    const prev = accountSyncQueues.get(cleanKey) || Promise.resolve();
    const next = prev.then(taskFn, taskFn);
    accountSyncQueues.set(cleanKey, next);
    next.finally(() => {
      if (accountSyncQueues.get(cleanKey) === next) {
        accountSyncQueues.delete(cleanKey);
      }
    });
    return next;
  }

  function accountToSupabaseRow(acc) {
    const row = {
      username: acc.username,
      password_hash: acc.passwordHash,
      role: acc.role,
      shop_name: acc.shopName,
      brand_name: acc.brandName || 'StudyKart',
      shop_logo: acc.shopLogo || null,
      shop_qr_token: acc.shopQrToken,
      mobile_features: {
        ...normalizeMobileFeatures(acc.mobileFeatures),
        ...(acc.settings && Object.keys(acc.settings).length ? { _shopSettings: acc.settings } : {}),
      },
      rate_bw: acc.rateBw,
      rate_color: acc.rateColor,
      rate_duplex: acc.rateDuplex,
      protected: Boolean(acc.protected),
      status: acc.status,
      valid_until: acc.validUntil,
      credits_inr: Number(acc.creditsInr || 0),
      plan_fee_inr: Number(acc.planFeeInr || 0),
      paid_amount_inr: Number(acc.paidAmountInr || 0),
      updated_at: acc.updatedAt || acc.createdAt || new Date().toISOString(),
    };
    if (isUuid(acc.id)) {
      row.id = acc.id;
    }
    return row;
  }

  async function syncAccountMetaFallback() {
    const metaMap = {};
    for (const a of accounts) {
      metaMap[a.username] = {
        mobileFeatures: normalizeMobileFeatures(a.mobileFeatures),
        settings: sanitizeAccountSettings(a.settings),
        planFeeInr: Number(a.planFeeInr || 0),
        paidAmountInr: Number(a.paidAmountInr || 0),
        updatedAt: a.updatedAt || a.createdAt || new Date().toISOString(),
      };
    }
    return syncToSupabase('global_config', {
      id: 'account_meta',
      version: Math.floor(Date.now() / 1000),
      payload: metaMap,
      updated_by: SUPER_HEAD_ADMIN_EMAIL,
      updated_at: new Date().toISOString(),
    });
  }

  async function pushSingleAccountPatch(acc, supaPatch) {
    const { supabaseUrl, supabaseServiceKey } = getSupabaseConfig() || {};
    if (!supabaseUrl || !supabaseServiceKey) {
      acc.pendingSupabaseSync = false;
      return;
    }
    const latestPatch = {
      ...supaPatch,
      updated_at: acc.updatedAt || supaPatch.updated_at || new Date().toISOString(),
    };
    if ('mobile_features' in latestPatch) {
      latestPatch.mobile_features = {
        ...normalizeMobileFeatures(acc.mobileFeatures),
        ...(acc.settings && Object.keys(acc.settings).length ? { _shopSettings: acc.settings } : {}),
      };
    }
    let accRes = { ok: false };
    let matchedById = false;
    if (isUuid(acc.id)) {
      accRes = await syncToSupabase('accounts', latestPatch, 'PATCH', `?id=eq.${encodeURIComponent(acc.id)}`);
      matchedById = accRes.ok && (!Array.isArray(accRes.data) || accRes.data.length > 0);
    }
    if (!matchedById) {
      accRes = await syncToSupabase('accounts', latestPatch, 'PATCH', `?username=eq.${encodeURIComponent(acc.username)}`);
      const matchedByUser = accRes.ok && (!Array.isArray(accRes.data) || accRes.data.length > 0);
      if (!matchedByUser) {
        accRes = await syncToSupabase('accounts', accountToSupabaseRow(acc));
      }
    }
    const metaRes = await syncAccountMetaFallback();
    if (accRes.ok || metaRes.ok) {
      if (accRes.ok) acc.syncedWithSupabase = true;
      if (acc.updatedAt === latestPatch.updated_at) {
        acc.pendingSupabaseSync = false;
        writeJson(accountsFile, accounts);
      }
    }
  }

  let accountsPullInFlight = null;
  async function pullAccountsFromSupabase({ username = null } = {}) {
    const { supabaseUrl, supabaseServiceKey } = getSupabaseConfig() || {};
    if (!supabaseUrl || !supabaseServiceKey) return { ok: false, skipped: true };
    if (!username && accountsPullInFlight) return accountsPullInFlight;

    const runPull = async () => {
      try {
        const pullStartSeq = localAccountMutationSeq;
        const cleanUser = username ? String(username).trim().toLowerCase() : '';
        const query = cleanUser ? `?username=eq.${encodeURIComponent(cleanUser)}&select=*` : '?select=*';
        const base = supabaseUrl.replace(/\/+$/, '');
        const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4500) : undefined;
        const [accRes, metaRes] = await Promise.all([
          fetch(`${base}/rest/v1/accounts${query}`, {
            headers: { apikey: supabaseServiceKey, Authorization: `Bearer ${supabaseServiceKey}` },
            signal,
          }),
          fetch(`${base}/rest/v1/global_config?id=eq.account_meta&select=payload,updated_at`, {
            headers: { apikey: supabaseServiceKey, Authorization: `Bearer ${supabaseServiceKey}` },
            signal,
          }).catch(() => null),
        ]);
        if (!accRes.ok) return { ok: false, status: accRes.status };
        const rows = await accRes.json();
        if (!Array.isArray(rows)) return { ok: false };
        let metaMap = {};
        let metaRowUpdatedMs = 0;
        if (metaRes?.ok) {
          const metaRows = await metaRes.json().catch(() => []);
          if (Array.isArray(metaRows) && metaRows[0]?.payload && typeof metaRows[0].payload === 'object') {
            metaMap = metaRows[0].payload;
            metaRowUpdatedMs = Date.parse(metaRows[0]?.updated_at || '') || 0;
          }
        }
        let changed = false;
        const pendingToPush = [];
        const changedAccounts = [];
        const deletedAccounts = [];
        for (const row of rows) {
          if (!row?.username) continue;
          const rUser = String(row.username).trim().toLowerCase();
          const idx = accounts.findIndex((a) => a.id === row.id || a.username === rUser);
          const existing = idx !== -1 ? accounts[idx] : null;
          if (existing) {
            const userSeq = localMutationSeqByUser.get(rUser) || localMutationSeqByUser.get(existing.username) || 0;
            if (userSeq > pullStartSeq) {
              continue;
            }
          }
          const fallbackMeta = metaMap[rUser] || {};
          const existingUpdatedMs = Date.parse(existing?.updatedAt || '') || 0;
          const rowUpdatedMs = Date.parse(row.updated_at || '') || 0;
          const metaUpdatedMs = Date.parse(fallbackMeta.updatedAt || '') || metaRowUpdatedMs || 0;
          const remoteUpdatedMs = Math.max(rowUpdatedMs, metaUpdatedMs);
          if (existing && (existing.pendingSupabaseSync === true || (existingUpdatedMs > 0 && existingUpdatedMs > remoteUpdatedMs))) {
            pendingToPush.push(existing);
            continue;
          }
          const rawMf = row.mobile_features && typeof row.mobile_features === 'object' ? row.mobile_features : null;
          const hasRawFeatureKeys = Boolean(rawMf && Object.keys(rawMf).some((k) => k !== '_shopSettings'));
          const hasFallbackFeatures = Boolean(
            fallbackMeta.mobileFeatures &&
              typeof fallbackMeta.mobileFeatures === 'object' &&
              Object.keys(fallbackMeta.mobileFeatures).length > 0
          );
          const metaIsNewerThanRow = metaUpdatedMs > rowUpdatedMs;
          const chosenSettingsSource =
            metaIsNewerThanRow && fallbackMeta.settings && Object.keys(fallbackMeta.settings).length > 0
              ? fallbackMeta.settings
              : rawMf?._shopSettings || fallbackMeta.settings || existing?.settings || {};
          const chosenFeaturesSource =
            metaIsNewerThanRow && hasFallbackFeatures
              ? fallbackMeta.mobileFeatures
              : hasRawFeatureKeys
              ? rawMf
              : hasFallbackFeatures
              ? fallbackMeta.mobileFeatures
              : existing?.mobileFeatures || DEFAULT_MOBILE_FEATURES;
          const mergedSettings = sanitizeAccountSettings(chosenSettingsSource);
          const mergedFeatures = normalizeMobileFeatures(chosenFeaturesSource);
          const remoteTs =
            remoteUpdatedMs > 0
              ? new Date(remoteUpdatedMs).toISOString()
              : existing?.updatedAt || row.created_at || new Date().toISOString();
          const merged = {
            id: row.id || existing?.id || crypto.randomUUID(),
            username: rUser,
            passwordHash: row.password_hash || existing?.passwordHash || '',
            role: row.role || existing?.role || 'standard_user',
            shopName: row.shop_name || existing?.shopName || 'StudyKart',
            brandName: row.brand_name || existing?.brandName || 'StudyKart',
            shopLogo: row.shop_logo ?? existing?.shopLogo ?? '',
            shopQrToken: row.shop_qr_token || existing?.shopQrToken || generateShopQrToken(),
            mobileFeatures: mergedFeatures,
            settings: mergedSettings,
            rateBw: Number(row.rate_bw ?? existing?.rateBw ?? 2),
            rateColor: Number(row.rate_color ?? existing?.rateColor ?? 10),
            rateDuplex: Number(row.rate_duplex ?? existing?.rateDuplex ?? 1.5),
            protected: Boolean(row.protected || rUser === SUPER_HEAD_ADMIN_EMAIL),
            status: row.status || existing?.status || 'active',
            validUntil: row.valid_until || existing?.validUntil || new Date(Date.now() + 30 * 86400000).toISOString(),
            creditsInr: Number(row.credits_inr ?? existing?.creditsInr ?? 0),
            planFeeInr: Number(row.plan_fee_inr ?? fallbackMeta.planFeeInr ?? existing?.planFeeInr ?? 0),
            paidAmountInr: Number(row.paid_amount_inr ?? fallbackMeta.paidAmountInr ?? existing?.paidAmountInr ?? 0),
            createdAt: row.created_at || existing?.createdAt || new Date().toISOString(),
            updatedAt: remoteTs,
            pendingSupabaseSync: false,
            syncedWithSupabase: true,
          };
          const prevSanitized = existing ? sanitizeAccount(existing) : null;
          const nextSanitized = sanitizeAccount(merged);
          const hasMeaningfulDiff = !prevSanitized || JSON.stringify(prevSanitized) !== JSON.stringify(nextSanitized);
          if (idx !== -1) {
            accounts[idx] = merged;
          } else {
            accounts.push(merged);
          }
          if (hasMeaningfulDiff) {
            changedAccounts.push({ before: prevSanitized, after: nextSanitized });
          }
          changed = true;
        }
        if (!cleanUser && rows.length > 0) {
          const remoteIds = new Set(rows.map((r) => r.id).filter(Boolean));
          const remoteUsers = new Set(
            rows.map((r) => String(r.username || '').trim().toLowerCase()).filter(Boolean)
          );
          const survivors = [];
          for (const acc of accounts) {
            const u = String(acc.username || '').trim().toLowerCase();
            const userSeq = localMutationSeqByUser.get(u) || 0;
            const isProtected = Boolean(acc.protected || u === SUPER_HEAD_ADMIN_EMAIL);
            if (
              !isProtected &&
              acc.pendingSupabaseSync !== true &&
              userSeq <= pullStartSeq &&
              !remoteIds.has(acc.id) &&
              !remoteUsers.has(u)
            ) {
              deletedAccounts.push(sanitizeAccount(acc));
              changed = true;
              continue;
            }
            survivors.push(acc);
          }
          if (deletedAccounts.length > 0) {
            accounts = survivors;
          }
        } else if (cleanUser && rows.length === 0) {
          const existing = accounts.find((a) => a.username === cleanUser);
          const userSeq = localMutationSeqByUser.get(cleanUser) || 0;
          if (
            existing &&
            !existing.protected &&
            existing.username !== SUPER_HEAD_ADMIN_EMAIL &&
            existing.pendingSupabaseSync !== true &&
            existing.syncedWithSupabase === true &&
            userSeq <= pullStartSeq
          ) {
            deletedAccounts.push(sanitizeAccount(existing));
            accounts = accounts.filter((a) => a.id !== existing.id);
            changed = true;
          }
        }
        if (changed) {
          ensureSuperHeadAdmin();
          writeJson(accountsFile, accounts);
        }
        for (const pendingAcc of pendingToPush) {
          enqueueAccountSync(pendingAcc.username, () =>
            pushSingleAccountPatch(pendingAcc, accountToSupabaseRow(pendingAcc))
          ).catch(() => {});
        }
        return { ok: true, count: rows.length, changedAccounts, deletedAccounts };
      } catch (err) {
        return { ok: false, error: err?.message || 'Pull failed' };
      }
    };

    if (username) return runPull();
    accountsPullInFlight = runPull().finally(() => {
      accountsPullInFlight = null;
    });
    return accountsPullInFlight;
  }

  async function pushAllAccountsToSupabase() {
    ensureSuperHeadAdmin();
    let pushed = 0;
    for (const acc of accounts) {
      const res = await enqueueAccountSync(acc.username, () => syncToSupabase('accounts', accountToSupabaseRow(acc)));
      if (res.ok) {
        pushed++;
        if (acc.pendingSupabaseSync) {
          acc.pendingSupabaseSync = false;
        }
      }
    }
    await syncAccountMetaFallback();
    writeJson(accountsFile, accounts);
    return { ok: pushed > 0, pushed, total: accounts.length };
  }

  function findAccountById(id) {
    let acc = accounts.find((a) => a.id === id);
    if (!acc && id === 'super-head-admin-root') {
      acc = accounts.find((a) => a.username === SUPER_HEAD_ADMIN_EMAIL);
    }
    return acc || null;
  }

  function sanitizeAccount(acc) {
    return {
      id: acc.id,
      username: acc.username,
      role: acc.role,
      shopName: acc.shopName || 'StudyKart',
      brandName: acc.brandName || 'StudyKart',
      shopLogo: acc.shopLogo || '',
      shopQrToken: acc.shopQrToken || '',
      mobileFeatures: normalizeMobileFeatures(acc.mobileFeatures),
      settings: sanitizeAccountSettings(acc.settings),
      rateBw: Number(acc.rateBw ?? 2),
      rateColor: Number(acc.rateColor ?? 10),
      rateDuplex: Number(acc.rateDuplex ?? 1.5),
      protected: Boolean(acc.protected),
      status: acc.status,
      validUntil: acc.validUntil,
      creditsInr: Number(acc.creditsInr || 0),
      planFeeInr: Number(acc.planFeeInr || 0),
      paidAmountInr: Number(acc.paidAmountInr || 0),
      upcomingBalanceInr: Math.max(0, Number(acc.planFeeInr || 0) - Number(acc.paidAmountInr || 0)),
      createdAt: acc.createdAt,
      updatedAt: acc.updatedAt || acc.createdAt,
    };
  }

  function listAccounts() {
    ensureSuperHeadAdmin();
    return accounts.map(sanitizeAccount);
  }

  function getAccountById(id) {
    ensureSuperHeadAdmin();
    const acc = findAccountById(id);
    return acc ? sanitizeAccount(acc) : null;
  }

  function getAccountByQrToken(token) {
    ensureSuperHeadAdmin();
    const clean = String(token || '').trim();
    if (!clean) return null;
    const acc = accounts.find((a) => a.shopQrToken === clean);
    return acc ? sanitizeAccount(acc) : null;
  }

  async function createAccount({
    username,
    password,
    role = 'standard_user',
    shopName = '',
    brandName = 'StudyKart',
    shopLogo = '',
    rateBw = 2,
    rateColor = 10,
    rateDuplex = 1.5,
    validDays = 30,
    creditsInr = 0,
    planFeeInr = 0,
    paidAmountInr = 0,
  }) {
    const cleanUser = String(username || '').trim().toLowerCase();
    const cleanShopName = String(shopName || '').trim();
    if (!cleanUser || !password) {
      throw new Error('Username and password are required');
    }
    if (!cleanShopName) {
      throw new Error('Shop Name is required');
    }
    if (accounts.some((a) => a.username === cleanUser)) {
      throw new Error('Account already exists');
    }
    if (role === 'head_admin') {
      throw new Error('Only one Super Head Admin is allowed. Create an Operator or Standard User account.');
    }
    const cleanLogo = validateShopLogo(shopLogo);
    const allowedRoles = ['operator', 'standard_user'];
    const finalRole = allowedRoles.includes(role) ? role : 'standard_user';
    const days = Math.max(1, Number(validDays) || 30);
    const validUntil = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();

    const nowIso = new Date().toISOString();
    const acc = {
      id: crypto.randomUUID(),
      username: cleanUser,
      passwordHash: hashSecret(password),
      role: finalRole,
      shopName: cleanShopName,
      brandName: String(brandName || 'StudyKart').trim() || 'StudyKart',
      shopLogo: cleanLogo,
      shopQrToken: generateShopQrToken(),
      mobileFeatures: { ...DEFAULT_MOBILE_FEATURES },
      settings: {},
      rateBw: Math.max(0, Number(rateBw ?? 2)),
      rateColor: Math.max(0, Number(rateColor ?? 10)),
      rateDuplex: Math.max(0, Number(rateDuplex ?? 1.5)),
      protected: false,
      status: 'active',
      validUntil,
      creditsInr: Math.max(0, Number(creditsInr) || 0),
      planFeeInr: Math.max(0, Number(planFeeInr) || 0),
      paidAmountInr: Math.max(0, Number(paidAmountInr) || 0),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    acc.pendingSupabaseSync = true;
    accounts.push(acc);
    writeJson(accountsFile, accounts);

    const syncRes = await enqueueAccountSync(acc.username, () => syncToSupabase('accounts', accountToSupabaseRow(acc)));
    await syncAccountMetaFallback();
    if (syncRes?.ok) {
      acc.pendingSupabaseSync = false;
      acc.syncedWithSupabase = true;
      writeJson(accountsFile, accounts);
    }

    return sanitizeAccount(acc);
  }

  async function updateAccountStatus(
    id,
    {
      status,
      addDays,
      validUntil,
      creditsInr,
      planFeeInr,
      paidAmountInr,
      shopName,
      brandName,
      shopLogo,
      username,
      password,
      rateBw,
      rateColor,
      rateDuplex,
      mobileFeatures,
      settings,
      resetQrToken,
    }
  ) {
    ensureSuperHeadAdmin();
    const acc = findAccountById(id);
    if (!acc) return { error: 'Account not found', statusCode: 404 };
    if (acc.protected && status && status !== 'active') {
      return { error: 'Super Head Admin is protected and cannot be suspended or blocked.', statusCode: 403 };
    }

    const supaPatch = {};

    if (!acc.protected && ['active', 'suspended', 'blocked'].includes(status)) {
      acc.status = status;
      supaPatch.status = acc.status;
    }
    if (username !== undefined && !acc.protected) {
      const nextUser = String(username || '').trim().toLowerCase();
      if (!nextUser) return { error: 'Login ID cannot be empty', statusCode: 400 };
      if (accounts.some((a) => a.id !== acc.id && a.username === nextUser)) {
        return { error: 'That Login / User ID is already in use', statusCode: 409 };
      }
      acc.username = nextUser;
      supaPatch.username = acc.username;
    }
    if (password !== undefined && String(password).length > 0) {
      if (String(password).length < 4) {
        return { error: 'Password must be at least 4 characters', statusCode: 400 };
      }
      acc.passwordHash = hashSecret(password);
      supaPatch.password_hash = acc.passwordHash;
    }
    if (validUntil) {
      const parsedMs = new Date(validUntil).getTime();
      if (!Number.isFinite(parsedMs)) {
        return { error: 'Invalid expiry date format', statusCode: 400 };
      }
      acc.validUntil = new Date(parsedMs).toISOString();
      supaPatch.valid_until = acc.validUntil;
    } else if (addDays !== undefined) {
      const baseMs = Math.max(Date.now(), new Date(acc.validUntil).getTime() || Date.now());
      acc.validUntil = new Date(baseMs + Number(addDays) * 24 * 60 * 60 * 1000).toISOString();
      supaPatch.valid_until = acc.validUntil;
    }
    if (creditsInr !== undefined) {
      acc.creditsInr = Math.max(0, Number(creditsInr) || 0);
      supaPatch.credits_inr = acc.creditsInr;
    }
    if (planFeeInr !== undefined) {
      acc.planFeeInr = Math.max(0, Number(planFeeInr) || 0);
      supaPatch.plan_fee_inr = acc.planFeeInr;
    }
    if (paidAmountInr !== undefined) {
      acc.paidAmountInr = Math.max(0, Number(paidAmountInr) || 0);
      supaPatch.paid_amount_inr = acc.paidAmountInr;
    }
    if (shopName !== undefined) {
      const trimmedShop = String(shopName).trim();
      if (!trimmedShop) return { error: 'Shop Name cannot be empty', statusCode: 400 };
      acc.shopName = trimmedShop;
      supaPatch.shop_name = acc.shopName;
    }
    if (brandName !== undefined) {
      acc.brandName = String(brandName).trim() || 'StudyKart';
      supaPatch.brand_name = acc.brandName;
    }
    if (shopLogo !== undefined) {
      try {
        acc.shopLogo = validateShopLogo(shopLogo);
        supaPatch.shop_logo = acc.shopLogo || null;
      } catch (err) {
        return { error: err.message, statusCode: 400 };
      }
    }
    if (rateBw !== undefined) {
      acc.rateBw = Math.max(0, Number(rateBw) || 0);
      supaPatch.rate_bw = acc.rateBw;
    }
    if (rateColor !== undefined) {
      acc.rateColor = Math.max(0, Number(rateColor) || 0);
      supaPatch.rate_color = acc.rateColor;
    }
    if (rateDuplex !== undefined) {
      acc.rateDuplex = Math.max(0, Number(rateDuplex) || 0);
      supaPatch.rate_duplex = acc.rateDuplex;
    }
    if (mobileFeatures && typeof mobileFeatures === 'object') {
      acc.mobileFeatures = normalizeMobileFeatures({
        ...(acc.mobileFeatures || DEFAULT_MOBILE_FEATURES),
        ...mobileFeatures,
      });
      supaPatch.mobile_features = {
        ...acc.mobileFeatures,
        ...(acc.settings && Object.keys(acc.settings).length ? { _shopSettings: acc.settings } : {}),
      };
    }
    if (settings && typeof settings === 'object') {
      const prev = sanitizeAccountSettings(acc.settings);
      const next = { ...prev, ...settings };
      if (settings.theme && typeof settings.theme === 'object') {
        next.theme = { ...(prev.theme || {}), ...settings.theme };
      }
      acc.settings = sanitizeAccountSettings(next);
      supaPatch.mobile_features = {
        ...normalizeMobileFeatures(acc.mobileFeatures),
        _shopSettings: acc.settings,
      };
    }
    if (resetQrToken === true) {
      acc.shopQrToken = generateShopQrToken();
      supaPatch.shop_qr_token = acc.shopQrToken;
    }

    const mutatedAt = markLocalAccountMutation(acc);
    acc.pendingSupabaseSync = true;
    supaPatch.updated_at = mutatedAt;

    writeJson(accountsFile, accounts);
    await enqueueAccountSync(acc.username, () => pushSingleAccountPatch(acc, supaPatch));
    return { account: sanitizeAccount(acc) };
  }

  async function rotateShopQrToken(id) {
    return updateAccountStatus(id, { resetQrToken: true });
  }

  async function deleteAccount(id) {
    const acc = accounts.find((a) => a.id === id);
    if (!acc) return { error: 'Account not found', statusCode: 404 };
    if (acc.protected) {
      return { error: 'Super Head Admin cannot be deleted.', statusCode: 403 };
    }
    const deletedSnapshot = sanitizeAccount(acc);
    accounts = accounts.filter((a) => a.id !== id);
    writeJson(accountsFile, accounts);
    const delQuery = isUuid(id) ? `?id=eq.${encodeURIComponent(id)}` : `?username=eq.${encodeURIComponent(acc.username)}`;
    await syncToSupabase('accounts', null, 'DELETE', delQuery);
    await syncAccountMetaFallback();
    return { deleted: true, account: deletedSnapshot };
  }

  function authenticate(username, password) {
    ensureSuperHeadAdmin();
    const cleanUser = String(username || '').trim().toLowerCase();
    const acc = accounts.find((a) => a.username === cleanUser);
    if (!acc) return { ok: false, error: 'Account not found. Contact Head Admin.' };
    if (acc.passwordHash !== hashSecret(password)) {
      return { ok: false, error: 'Invalid credentials.' };
    }
    if (acc.status !== 'active') {
      return {
        ok: false,
        blocked: true,
        status: acc.status,
        error: 'Your account has been suspended. Please contact admin.',
      };
    }
    if (new Date(acc.validUntil).getTime() <= Date.now()) {
      return {
        ok: false,
        expired: true,
        account: sanitizeAccount(acc),
        error: 'Account premium has expired. Please pay the renewal fee or contact Head Admin.',
      };
    }
    return { ok: true, account: sanitizeAccount(acc) };
  }

  async function authenticateAsync(username, password) {
    const cleanUser = String(username || '').trim().toLowerCase();
    if (cleanUser) {
      await pullAccountsFromSupabase({ username: cleanUser }).catch(() => {});
    }
    return authenticate(cleanUser, password);
  }

  async function extendAccountValidity(id, days = 30, paymentAmountInr = 0) {
    ensureSuperHeadAdmin();
    const acc = accounts.find((a) => a.id === id);
    if (!acc) return { ok: false, error: 'Account not found', statusCode: 404 };
    const addDays = Math.max(1, Math.min(3650, parseInt(days, 10) || 30));
    const currentExpiry = new Date(acc.validUntil || 0).getTime();
    const baseMs = Number.isFinite(currentExpiry) && currentExpiry > Date.now() ? currentExpiry : Date.now();
    acc.validUntil = new Date(baseMs + addDays * 86400000).toISOString();
    acc.status = 'active';
    const paidAdd = Math.max(0, Number(paymentAmountInr || 0));
    if (paidAdd > 0) {
      acc.paidAmountInr = Math.round(((Number(acc.paidAmountInr) || 0) + paidAdd) * 100) / 100;
      if (Number(acc.planFeeInr || 0) <= 0) {
        acc.planFeeInr = paidAdd;
      }
    }
    const mutatedAt = markLocalAccountMutation(acc);
    writeJson(accountsFile, accounts);
    await enqueueAccountSync(acc.username, () =>
      pushSingleAccountPatch(acc, {
        valid_until: acc.validUntil,
        status: acc.status,
        paid_amount_inr: acc.paidAmountInr,
        plan_fee_inr: acc.planFeeInr,
        updated_at: mutatedAt,
      })
    );
    return { ok: true, account: sanitizeAccount(acc), addedDays: addDays };
  }

  async function submitRenewalRequest({
    accountId,
    amountInr = 499,
    renewalDays = 30,
    paymentMethod = 'manual_upi',
    utrRef = '',
    note = '',
  }) {
    const acc = accounts.find((a) => a.id === accountId);
    if (!acc) return { ok: false, error: 'Account not found', statusCode: 404 };
    const cleanUtr = String(utrRef || '').trim().slice(0, 80);
    const cleanNote = String(note || '').trim().slice(0, 300);
    const reqItem = {
      id: crypto.randomUUID(),
      accountId: acc.id,
      username: acc.username,
      shopName: acc.shopName || 'StudyKart',
      amountInr: Math.max(0, Number(amountInr) || 499),
      renewalDays: Math.max(1, parseInt(renewalDays, 10) || 30),
      paymentMethod: String(paymentMethod || 'manual_upi'),
      utrRef: cleanUtr,
      note: cleanNote,
      status: 'pending',
      reviewedBy: '',
      reviewedAt: null,
      createdAt: new Date().toISOString(),
    };
    renewalRequests.unshift(reqItem);
    writeJson(renewalRequestsFile, renewalRequests);
    await syncToSupabase('renewal_requests', {
      id: reqItem.id,
      account_id: reqItem.accountId,
      username: reqItem.username,
      shop_name: reqItem.shopName,
      amount_inr: reqItem.amountInr,
      renewal_days: reqItem.renewalDays,
      payment_method: reqItem.paymentMethod,
      utr_ref: reqItem.utrRef,
      note: reqItem.note,
      status: reqItem.status,
      created_at: reqItem.createdAt,
    });
    return { ok: true, request: reqItem };
  }

  function listRenewalRequests(statusFilter = '') {
    const clean = String(statusFilter || '').toLowerCase();
    return renewalRequests
      .filter((r) => (!clean || clean === 'all' ? true : r.status === clean))
      .slice(0, 200);
  }

  async function reviewRenewalRequest({ requestId, action, extendDays, reviewerUsername = SUPER_HEAD_ADMIN_EMAIL }) {
    const item = renewalRequests.find((r) => r.id === requestId);
    if (!item) return { ok: false, error: 'Renewal request not found', statusCode: 404 };
    if (item.status !== 'pending') {
      return { ok: false, error: `Request is already ${item.status}.`, statusCode: 400 };
    }
    const nowIso = new Date().toISOString();
    if (action === 'approve') {
      const daysToAdd = Math.max(1, parseInt(extendDays || item.renewalDays, 10) || 30);
      const extRes = await extendAccountValidity(item.accountId, daysToAdd, item.amountInr);
      if (!extRes.ok) return extRes;
      item.status = 'approved';
      item.renewalDays = daysToAdd;
      item.reviewedBy = reviewerUsername;
      item.reviewedAt = nowIso;
      writeJson(renewalRequestsFile, renewalRequests);
      await syncToSupabase(
        'renewal_requests',
        { status: item.status, renewal_days: daysToAdd, reviewed_by: item.reviewedBy, reviewed_at: nowIso },
        'PATCH',
        `?id=eq.${encodeURIComponent(item.id)}`
      );
      return { ok: true, request: item, account: extRes.account };
    }
    if (action === 'reject') {
      item.status = 'rejected';
      item.reviewedBy = reviewerUsername;
      item.reviewedAt = nowIso;
      writeJson(renewalRequestsFile, renewalRequests);
      await syncToSupabase(
        'renewal_requests',
        { status: item.status, reviewed_by: item.reviewedBy, reviewed_at: nowIso },
        'PATCH',
        `?id=eq.${encodeURIComponent(item.id)}`
      );
      return { ok: true, request: item };
    }
    return { ok: false, error: 'Invalid review action (use approve or reject).', statusCode: 400 };
  }

  async function deductCredits(username, amountInr) {
    const cleanUser = String(username || '').trim().toLowerCase();
    const acc = accounts.find((a) => a.username === cleanUser);
    if (!acc || acc.status !== 'active' || new Date(acc.validUntil).getTime() <= Date.now()) {
      return { ok: false, error: 'Active account required for credit payment' };
    }
    if (Number(acc.creditsInr) < Number(amountInr)) {
      return { ok: false, error: `Insufficient credits (Available: ₹${acc.creditsInr})` };
    }
    acc.creditsInr = Math.round((Number(acc.creditsInr) - Number(amountInr)) * 100) / 100;
    const mutatedAt = markLocalAccountMutation(acc);
    writeJson(accountsFile, accounts);
    await enqueueAccountSync(acc.username, () =>
      pushSingleAccountPatch(acc, { credits_inr: acc.creditsInr, updated_at: mutatedAt })
    );
    return { ok: true, remainingCredits: acc.creditsInr };
  }

  async function pushGlobalConfig(configPayload, updatedBy = SUPER_HEAD_ADMIN_EMAIL) {
    const version = Math.floor(Date.now() / 1000);
    const res = await syncToSupabase('global_config', {
      id: 'default',
      version,
      payload: configPayload,
      updated_by: updatedBy,
      updated_at: new Date().toISOString(),
    });
    return { pushed: res.ok, version, skipped: Boolean(res.skipped) };
  }

  async function pullGlobalConfig() {
    const res = await syncToSupabase('global_config', null, 'GET', '?id=eq.default&select=*');
    if (!res.ok || !Array.isArray(res.data) || !res.data[0]) return null;
    return res.data[0];
  }

  async function recordPrintLog(job) {
    const entry = {
      id: job.id,
      accountUsername: job.accountUsername || job.customerName || 'walk-in',
      originalName: job.originalName,
      mimeType: job.mimeType,
      pageCount: job.pageCount || 1,
      copies: job.copies || 1,
      colorMode: job.colorMode || 'bw',
      duplex: Boolean(job.duplex),
      paperSize: job.paperSize || 'A4',
      amountInr: Number(job.amountInr || 0),
      paymentStatus: job.paymentStatus || 'not_required',
      status: job.status,
      errorMessage: job.errorMessage || null,
      purgedAt: job.purgedAt || null,
      createdAt: new Date(job.createdAt || Date.now()).toISOString(),
    };

    const idx = logs.findIndex((l) => l.id === entry.id);
    if (idx >= 0) logs[idx] = entry;
    else logs.unshift(entry);
    logs = logs.slice(0, 250);
    writeJson(logsFile, logs);

    await syncToSupabase('print_logs', {
      id: entry.id,
      account_username: entry.accountUsername,
      original_name: entry.originalName,
      mime_type: entry.mimeType,
      page_count: entry.pageCount,
      copies: entry.copies,
      color_mode: entry.colorMode,
      duplex: entry.duplex,
      paper_size: entry.paperSize,
      amount_inr: entry.amountInr,
      payment_status: entry.paymentStatus,
      status: entry.status,
      error_message: entry.errorMessage,
      purged_at: entry.purgedAt,
      created_at: entry.createdAt,
    });

    return entry;
  }

  function listLogs() {
    return logs;
  }

  // --- Terminal Heartbeats & Global Broadcasts ---
  async function recordTerminalHeartbeat({
    terminalId,
    shopUserId,
    shopName,
    localIp = '',
    appVersion = '1.0.0',
    activeQueueCount = 0,
  }) {
    if (!terminalId || !shopUserId) {
      throw new Error('terminalId and shopUserId are required');
    }
    const nowIso = new Date().toISOString();
    const record = {
      terminalId: String(terminalId).slice(0, 64),
      shopUserId: String(shopUserId),
      shopName: String(shopName || 'StudyKart').slice(0, 100),
      localIp: String(localIp || '').slice(0, 45),
      appVersion: String(appVersion || '1.0.0').slice(0, 24),
      activeQueueCount: Math.max(0, Number(activeQueueCount) || 0),
      lastPingAt: nowIso,
    };
    heartbeats[record.terminalId] = record;
    writeJson(heartbeatsFile, heartbeats);

    if (/^[0-9a-f-]{36}$/i.test(record.shopUserId)) {
      await syncToSupabase('terminal_heartbeats', {
        terminal_id: record.terminalId,
        shop_user_id: record.shopUserId,
        shop_name: record.shopName,
        local_ip: record.localIp,
        app_version: record.appVersion,
        active_queue_count: record.activeQueueCount,
        last_ping_at: record.lastPingAt,
      });
    }
    return {
      ...record,
      online: true,
    };
  }

  async function listTerminalHeartbeats() {
    const remote = await syncToSupabase('terminal_heartbeats', null, 'GET', '?select=*&order=last_ping_at.desc');
    if (remote.ok && Array.isArray(remote.data)) {
      for (const row of remote.data) {
        heartbeats[row.terminal_id] = {
          terminalId: row.terminal_id,
          shopUserId: row.shop_user_id,
          shopName: row.shop_name,
          localIp: row.local_ip,
          appVersion: row.app_version,
          activeQueueCount: row.active_queue_count || 0,
          lastPingAt: row.last_ping_at,
        };
      }
      writeJson(heartbeatsFile, heartbeats);
    }
    const now = Date.now();
    return Object.values(heartbeats)
      .map((h) => ({
        ...h,
        online: now - new Date(h.lastPingAt).getTime() <= 90 * 1000,
      }))
      .sort((a, b) => new Date(b.lastPingAt).getTime() - new Date(a.lastPingAt).getTime());
  }

  async function createBroadcast({ title, message, targetScope = 'all', createdBy }) {
    const cleanTitle = String(title || '').trim().slice(0, 120);
    const cleanMsg = String(message || '').trim().slice(0, 1000);
    if (!cleanTitle || !cleanMsg) {
      throw new Error('Broadcast title and message are required');
    }
    const item = {
      id: crypto.randomUUID(),
      title: cleanTitle,
      message: cleanMsg,
      targetScope: String(targetScope || 'all').slice(0, 32),
      createdBy: String(createdBy || 'head_admin'),
      createdAt: new Date().toISOString(),
    };
    broadcasts.unshift(item);
    broadcasts = broadcasts.slice(0, 100);
    writeJson(broadcastsFile, broadcasts);

    if (/^[0-9a-f-]{36}$/i.test(item.createdBy)) {
      await syncToSupabase('global_broadcasts', {
        id: item.id,
        title: item.title,
        message: item.message,
        target_scope: item.targetScope,
        created_by: item.createdBy,
        created_at: item.createdAt,
      });
    }
    return item;
  }

  async function listBroadcasts(targetUserId = null) {
    const remote = await syncToSupabase('global_broadcasts', null, 'GET', '?select=*&order=created_at.desc&limit=30');
    if (remote.ok && Array.isArray(remote.data)) {
      broadcasts = remote.data.map((r) => ({
        id: r.id,
        title: r.title,
        message: r.message,
        targetScope: r.target_scope,
        createdBy: r.created_by,
        createdAt: r.created_at,
      }));
      writeJson(broadcastsFile, broadcasts);
    }
    if (!targetUserId) return broadcasts;
    return broadcasts.filter((b) => b.targetScope === 'all' || b.targetScope === targetUserId);
  }

  // --- Support Tickets & Real-Time Chat (SK-SUP-YYYY-XXXX) ---
  function validateSupportImage(img) {
    if (!img) return '';
    const str = String(img).trim();
    if (!str) return '';
    if (!/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i.test(str)) {
      throw new Error('Attachment must be a valid PNG, JPEG, or WebP image.');
    }
    const base64Part = str.split(',')[1] || '';
    const decodedBytes = Math.floor((base64Part.length * 3) / 4);
    if (decodedBytes > 350 * 1024) {
      throw new Error('Screenshot image exceeds 350KB compressed limit.');
    }
    return str;
  }

  function parseSeqFromConvNo(convNo) {
    const m = /^SK-SUP-\d{4}-(\d+)$/i.exec(String(convNo || '').trim());
    return m ? parseInt(m[1], 10) || 0 : 0;
  }

  function nextConversationNo() {
    let maxSeq = Number(supportData.seq) || 0;
    for (const t of supportData.tickets) {
      const parsed = parseSeqFromConvNo(t.conversationNo);
      if (parsed > maxSeq) maxSeq = parsed;
    }
    const used = new Set(supportData.tickets.map((t) => String(t.conversationNo || '').trim()));
    const year = new Date().getUTCFullYear();
    let candidate = '';
    do {
      maxSeq += 1;
      candidate = `SK-SUP-${year}-${String(maxSeq).padStart(4, '0')}`;
    } while (used.has(candidate));
    supportData.seq = maxSeq;
    return candidate;
  }

  async function syncSupportStateToSupabase() {
    return syncToSupabase('global_config', {
      id: 'support_state',
      version: Math.floor(Date.now() / 1000),
      payload: {
        seq: Number(supportData.seq) || 0,
        tickets: supportData.tickets,
        messages: supportData.messages,
        updatedAt: new Date().toISOString(),
      },
      updated_by: SUPER_HEAD_ADMIN_EMAIL,
      updated_at: new Date().toISOString(),
    });
  }

  let supportPullInFlight = null;
  async function pullSupportTicketsFromSupabase() {
    const { supabaseUrl, supabaseServiceKey } = getSupabaseConfig() || {};
    if (!supabaseUrl || !supabaseServiceKey) return { ok: false, skipped: true, changed: false };
    if (supportPullInFlight) return supportPullInFlight;

    const run = async () => {
      try {
        const base = supabaseUrl.replace(/\/+$/, '');
        const signal =
          typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4500) : undefined;
        const res = await fetch(`${base}/rest/v1/global_config?id=eq.support_state&select=payload,updated_at`, {
          headers: { apikey: supabaseServiceKey, Authorization: `Bearer ${supabaseServiceKey}` },
          signal,
        });
        if (!res.ok) return { ok: false, status: res.status, changed: false };
        const rows = await res.json().catch(() => []);
        const payload = Array.isArray(rows) && rows[0]?.payload && typeof rows[0].payload === 'object' ? rows[0].payload : null;
        if (!payload) return { ok: true, changed: false, count: supportData.tickets.length };

        let changed = false;
        const remoteTickets = Array.isArray(payload.tickets) ? payload.tickets : [];
        const remoteMessages = Array.isArray(payload.messages) ? payload.messages : [];
        let maxSeq = Math.max(Number(supportData.seq) || 0, Number(payload.seq) || 0);
        for (const t of [...supportData.tickets, ...remoteTickets]) {
          maxSeq = Math.max(maxSeq, parseSeqFromConvNo(t?.conversationNo));
        }
        if (maxSeq > (Number(supportData.seq) || 0)) {
          supportData.seq = maxSeq;
          changed = true;
        }

        const usedConvNos = new Set(supportData.tickets.map((t) => String(t.conversationNo || '').trim()));
        for (const rt of remoteTickets) {
          if (!rt?.id) continue;
          const localIdx = supportData.tickets.findIndex((t) => t.id === rt.id);
          if (localIdx === -1) {
            const copy = { ...rt };
            if (!copy.conversationNo || usedConvNos.has(copy.conversationNo)) {
              copy.conversationNo = nextConversationNo();
            }
            usedConvNos.add(copy.conversationNo);
            supportData.tickets.push(copy);
            changed = true;
          } else {
            const lt = supportData.tickets[localIdx];
            const rMs = Date.parse(rt.updatedAt || rt.createdAt || '') || 0;
            const lMs = Date.parse(lt.updatedAt || lt.createdAt || '') || 0;
            if (rMs > lMs) {
              supportData.tickets[localIdx] = {
                ...lt,
                ...rt,
                conversationNo: lt.conversationNo || rt.conversationNo,
              };
              changed = true;
            }
          }
        }

        const msgKey = (m) =>
          `${m.ticketId}|${m.senderId || ''}|${m.createdAt || ''}|${String(m.message || '').slice(0, 80)}`;
        const existingKeys = new Set(supportData.messages.map(msgKey));
        let nextMsgId = supportData.messages.reduce((mx, m) => Math.max(mx, Number(m.id) || 0), 0);
        for (const rm of remoteMessages) {
          if (!rm?.ticketId) continue;
          const k = msgKey(rm);
          if (!existingKeys.has(k)) {
            existingKeys.add(k);
            nextMsgId += 1;
            supportData.messages.push({ ...rm, id: nextMsgId });
            changed = true;
          }
        }

        if (changed) {
          supportData.tickets.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
          supportData.messages.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
          writeJson(supportFile, supportData);
        }
        return { ok: true, changed, count: supportData.tickets.length };
      } catch (err) {
        return { ok: false, error: err?.message || String(err), changed: false };
      } finally {
        supportPullInFlight = null;
      }
    };
    supportPullInFlight = run();
    return supportPullInFlight;
  }

  async function createSupportTicket({ userId, shopName, username = '', subject, message, attachmentData = '' }) {
    const cleanSubject = String(subject || '').trim().slice(0, 160);
    const cleanMsg = String(message || '').trim().slice(0, 2000);
    const cleanAttachment = validateSupportImage(attachmentData);
    if (!cleanSubject || (!cleanMsg && !cleanAttachment)) {
      throw new Error('Subject and initial message or screenshot are required');
    }
    await pullSupportTicketsFromSupabase().catch(() => {});
    const nowIso = new Date().toISOString();
    const previewTxt = cleanMsg ? cleanMsg.slice(0, 120) : '[Screenshot attached]';
    const ticket = {
      id: crypto.randomUUID(),
      conversationNo: nextConversationNo(),
      userId,
      username,
      shopName: String(shopName || 'StudyKart Print QR').slice(0, 120),
      subject: cleanSubject,
      status: 'open',
      lastMessagePreview: previewTxt,
      createdAt: nowIso,
      updatedAt: nowIso,
      resolvedAt: null,
    };
    const msg = {
      id: (supportData.messages.length ? supportData.messages[supportData.messages.length - 1].id : 0) + 1,
      ticketId: ticket.id,
      senderId: userId,
      senderRole: 'shop_user',
      message: cleanMsg || (cleanAttachment ? '[Screenshot attached]' : ''),
      attachmentData: cleanAttachment || '',
      createdAt: nowIso,
    };
    supportData.tickets.unshift(ticket);
    supportData.messages.push(msg);
    writeJson(supportFile, supportData);

    await syncSupportStateToSupabase();
    if (/^[0-9a-f-]{36}$/i.test(String(userId))) {
      await syncToSupabase('support_tickets', {
        id: ticket.id,
        conversation_no: ticket.conversationNo,
        user_id: ticket.userId,
        shop_name: ticket.shopName,
        subject: ticket.subject,
        status: ticket.status,
        last_message_preview: ticket.lastMessagePreview,
        created_at: ticket.createdAt,
        updated_at: ticket.updatedAt,
      });
      await syncToSupabase('support_messages', {
        ticket_id: ticket.id,
        sender_id: userId,
        sender_role: 'shop_user',
        message: msg.message,
        attachment_data: cleanAttachment || null,
        created_at: nowIso,
      });
    }
    return { ticket, messages: [msg] };
  }

  function listSupportTickets({ userId, role, status = 'all', search = '' }) {
    let list = supportData.tickets;
    if (role !== 'head_admin') {
      list = list.filter((t) => t.userId === userId);
    }
    if (status && status !== 'all') {
      list = list.filter((t) => t.status === status);
    }
    const q = String(search || '').trim().toLowerCase();
    if (q) {
      list = list.filter(
        (t) =>
          t.conversationNo.toLowerCase().includes(q) ||
          (t.shopName || '').toLowerCase().includes(q) ||
          (t.username || '').toLowerCase().includes(q) ||
          (t.subject || '').toLowerCase().includes(q)
      );
    }
    return [...list].sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }

  function getSupportTicketDetail(ticketId, { userId, role }) {
    const ticket = supportData.tickets.find((t) => t.id === ticketId || t.conversationNo === ticketId);
    if (!ticket) return { error: 'Ticket not found', statusCode: 404 };
    if (role !== 'head_admin' && ticket.userId !== userId) {
      return { error: 'Forbidden: you can only view your own support tickets.', statusCode: 403 };
    }
    const messages = supportData.messages
      .filter((m) => m.ticketId === ticket.id)
      .sort((a, b) => a.id - b.id);
    return { ticket, messages };
  }

  async function addSupportMessage({ ticketId, senderId, senderRole, message, attachmentData = '' }) {
    const cleanMsg = String(message || '').trim().slice(0, 2000);
    let cleanAttachment = '';
    try {
      cleanAttachment = validateSupportImage(attachmentData);
    } catch (err) {
      return { error: err.message, statusCode: 400 };
    }
    if (!cleanMsg && !cleanAttachment) {
      return { error: 'Message or screenshot attachment cannot be empty', statusCode: 400 };
    }
    const ticket = supportData.tickets.find((t) => t.id === ticketId);
    if (!ticket) return { error: 'Ticket not found', statusCode: 404 };
    if (ticket.status === 'closed') {
      return { error: 'This ticket is closed. Only Head Admin can reopen it.', statusCode: 403 };
    }
    const normalizedRole = senderRole === 'head_admin' ? 'head_admin' : 'shop_user';
    if (normalizedRole !== 'head_admin' && ticket.userId !== senderId) {
      return { error: 'Forbidden: cannot post to another shop ticket.', statusCode: 403 };
    }
    const nowIso = new Date().toISOString();
    const msg = {
      id: (supportData.messages.length ? supportData.messages[supportData.messages.length - 1].id : 0) + 1,
      ticketId: ticket.id,
      senderId,
      senderRole: normalizedRole,
      message: cleanMsg || (cleanAttachment ? '[Screenshot attached]' : ''),
      attachmentData: cleanAttachment || '',
      createdAt: nowIso,
    };
    supportData.messages.push(msg);
    ticket.lastMessagePreview = cleanMsg ? cleanMsg.slice(0, 120) : '[Screenshot attached]';
    ticket.updatedAt = nowIso;
    if (normalizedRole === 'head_admin' && ticket.status === 'open') {
      ticket.status = 'in_progress';
    }
    writeJson(supportFile, supportData);
    await syncSupportStateToSupabase();

    if (/^[0-9a-f-]{36}$/i.test(String(senderId))) {
      await syncToSupabase('support_messages', {
        ticket_id: ticket.id,
        sender_id: senderId,
        sender_role: normalizedRole,
        message: msg.message,
        attachment_data: cleanAttachment || null,
        created_at: nowIso,
      });
      await syncToSupabase(
        'support_tickets',
        { status: ticket.status, last_message_preview: ticket.lastMessagePreview, updated_at: nowIso },
        'PATCH',
        `?id=eq.${encodeURIComponent(ticket.id)}`
      );
    }
    return { ticket, message: msg };
  }

  async function updateSupportTicketStatus({ ticketId, nextStatus, actorId, actorRole }) {
    const ticket = supportData.tickets.find((t) => t.id === ticketId);
    if (!ticket) return { error: 'Ticket not found', statusCode: 404 };

    const nowIso = new Date().toISOString();
    let sysMsg = null;

    if (actorRole === 'head_admin') {
      if (!['open', 'in_progress', 'awaiting_reconfirm', 'resolved', 'reopened', 'closed'].includes(nextStatus)) {
        return { error: 'Invalid ticket status', statusCode: 400 };
      }
      ticket.status = nextStatus;
      if (nextStatus === 'resolved' || nextStatus === 'closed') {
        ticket.resolvedAt = nowIso;
      } else if (nextStatus === 'reopened' || nextStatus === 'open') {
        ticket.resolvedAt = null;
      }
      if (nextStatus === 'awaiting_reconfirm') {
        sysMsg = {
          id: (supportData.messages.length ? supportData.messages[supportData.messages.length - 1].id : 0) + 1,
          ticketId: ticket.id,
          senderId: actorId,
          senderRole: 'head_admin',
          message:
            'System Notice: Head Admin marked this issue as resolved. Please confirm if your problem is fixed or reopen this conversation.',
          createdAt: nowIso,
        };
        supportData.messages.push(sysMsg);
        ticket.lastMessagePreview = sysMsg.message.slice(0, 120);
      } else if (nextStatus === 'closed') {
        sysMsg = {
          id: (supportData.messages.length ? supportData.messages[supportData.messages.length - 1].id : 0) + 1,
          ticketId: ticket.id,
          senderId: actorId,
          senderRole: 'head_admin',
          message: 'System Notice: Your problem is resolved. Ticket closed by Head Admin.',
          createdAt: nowIso,
        };
        supportData.messages.push(sysMsg);
        ticket.lastMessagePreview = sysMsg.message.slice(0, 120);
      } else if (nextStatus === 'reopened') {
        sysMsg = {
          id: (supportData.messages.length ? supportData.messages[supportData.messages.length - 1].id : 0) + 1,
          ticketId: ticket.id,
          senderId: actorId,
          senderRole: 'head_admin',
          message: 'System Notice: Head Admin reopened this support chat.',
          createdAt: nowIso,
        };
        supportData.messages.push(sysMsg);
        ticket.lastMessagePreview = sysMsg.message.slice(0, 120);
      }
    } else {
      if (ticket.userId !== actorId) {
        return { error: 'Forbidden: ticket ownership mismatch.', statusCode: 403 };
      }
      if (ticket.status === 'closed' || nextStatus === 'closed') {
        return { error: 'Only Head Admin can close or reopen a closed ticket.', statusCode: 403 };
      }
      if (ticket.status !== 'awaiting_reconfirm' || !['resolved', 'reopened'].includes(nextStatus)) {
        return { error: 'You can only confirm or reopen a ticket awaiting reconfirmation.', statusCode: 400 };
      }
      ticket.status = nextStatus;
      ticket.resolvedAt = nextStatus === 'resolved' ? nowIso : null;
      sysMsg = {
        id: (supportData.messages.length ? supportData.messages[supportData.messages.length - 1].id : 0) + 1,
        ticketId: ticket.id,
        senderId: actorId,
        senderRole: 'shop_user',
        message:
          nextStatus === 'resolved'
            ? 'System Notice: Shop user confirmed this issue is resolved.'
            : 'System Notice: Shop user reopened this ticket for further assistance.',
        createdAt: nowIso,
      };
      supportData.messages.push(sysMsg);
      ticket.lastMessagePreview = sysMsg.message.slice(0, 120);
    }

    ticket.updatedAt = nowIso;
    writeJson(supportFile, supportData);
    await syncSupportStateToSupabase();

    await syncToSupabase(
      'support_tickets',
      {
        status: ticket.status,
        resolved_at: ticket.resolvedAt,
        last_message_preview: ticket.lastMessagePreview,
        updated_at: ticket.updatedAt,
      },
      'PATCH',
      `?id=eq.${encodeURIComponent(ticket.id)}`
    );
    if (sysMsg && /^[0-9a-f-]{36}$/i.test(String(actorId))) {
      await syncToSupabase('support_messages', {
        ticket_id: ticket.id,
        sender_id: actorId,
        sender_role: sysMsg.senderRole,
        message: sysMsg.message,
        created_at: nowIso,
      });
    }

    return { ticket, systemMessage: sysMsg };
  }

  function getAdminDashboardStats() {
    ensureSuperHeadAdmin();
    const now = Date.now();
    const customerAccounts = accounts.filter((a) => a.role !== 'head_admin' && !a.protected).map(sanitizeAccount);
    let activeCustomers = 0;
    let expiredCustomers = 0;
    let expiringSoonCount = 0;
    let totalPaidFromCustomersInr = 0;
    let totalUpcomingBalanceInr = 0;

    const customers = customerAccounts.map((acc) => {
      const expiryMs = new Date(acc.validUntil).getTime() || now;
      const daysLeft = Math.ceil((expiryMs - now) / (24 * 60 * 60 * 1000));
      const isExpired = daysLeft <= 0;
      const isExpiringSoon = daysLeft > 0 && daysLeft <= 7;
      if (acc.status === 'active' && !isExpired) activeCustomers++;
      if (isExpired) expiredCustomers++;
      if (isExpiringSoon) expiringSoonCount++;
      totalPaidFromCustomersInr += Number(acc.paidAmountInr || 0);
      totalUpcomingBalanceInr += Number(acc.upcomingBalanceInr || 0);
      return {
        ...acc,
        daysLeft,
        isExpired,
        isExpiringSoon,
      };
    });

    const expiringSoonList = [...customers]
      .filter((c) => c.daysLeft <= 14)
      .sort((a, b) => a.daysLeft - b.daysLeft);

    const paidPrintRevenueInr = logs
      .filter((l) => l.paymentStatus === 'paid')
      .reduce((sum, l) => sum + Number(l.amountInr || 0), 0);

    return {
      totalCustomers: customers.length,
      activeCustomers,
      suspendedCustomers: customers.filter((c) => c.status !== 'active').length,
      expiredCustomers,
      expiringSoonCount,
      totalPaymentReceivedInr: Math.round((totalPaidFromCustomersInr + paidPrintRevenueInr) * 100) / 100,
      subscriptionPaidInr: Math.round(totalPaidFromCustomersInr * 100) / 100,
      printRevenueInr: Math.round(paidPrintRevenueInr * 100) / 100,
      totalUpcomingBalanceInr: Math.round(totalUpcomingBalanceInr * 100) / 100,
      expiringSoonList,
      customers,
    };
  }

  return {
    SUPER_HEAD_ADMIN_EMAIL,
    DEFAULT_MOBILE_FEATURES,
    listAccounts,
    getAdminDashboardStats,
    getAccountById,
    getAccountByQrToken,
    createAccount,
    updateAccount: updateAccountStatus,
    updateAccountStatus,
    rotateShopQrToken,
    deleteAccount,
    authenticate,
    authenticateAsync,
    pullAccountsFromSupabase,
    pushAllAccountsToSupabase,
    extendAccountValidity,
    submitRenewalRequest,
    listRenewalRequests,
    reviewRenewalRequest,
    deductCredits,
    pushGlobalConfig,
    pullGlobalConfig,
    testSupabaseConnection,
    recordPrintLog,
    listLogs,
    recordTerminalHeartbeat,
    listTerminalHeartbeats,
    createBroadcast,
    listBroadcasts,
    createSupportTicket,
    pullSupportTicketsFromSupabase,
    listSupportTickets,
    getSupportTicketDetail,
    addSupportMessage,
    updateSupportTicketStatus,
  };
}

module.exports = { createAccessAndLogStore, SUPER_HEAD_ADMIN_EMAIL };
