const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  createPrintServer,
  verifyRazorpaySignature,
  calculateJobAmountInr,
  sanitizePublicConfig,
} = require('../server');
const { createAccessAndLogStore, SUPER_HEAD_ADMIN_EMAIL } = require('../supabase-sync');
const { printImagesToWindowsPrinter } = require('../win-printer');
const {
  loadConfig,
  saveConfig,
  classifyPrinterPort,
  pickDefaultPrinterForMode,
} = require('../config');

async function runTests() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'np-test-'));
  const configPath = path.join(tempDir, 'config.json');

  // 1. Config & USB/LAN port classification tests
  assert.strictEqual(classifyPrinterPort('USB001', 'EPSON L3250 Series (Copy 3)'), 'usb');
  assert.strictEqual(classifyPrinterPort('IP_192.168.1.50', 'HP LaserJet'), 'lan');
  assert.strictEqual(classifyPrinterPort('PORTPROMPT:', 'Microsoft Print to PDF'), 'virtual');
  assert.strictEqual(classifyPrinterPort('nul:', 'OneNote (Desktop)'), 'virtual');

  const printers = [
    { name: 'Microsoft Print to PDF', kind: 'virtual' },
    { name: 'EPSON L3250 Series (Copy 3)', kind: 'usb' },
    { name: 'HP Network Laser', kind: 'lan' },
  ];
  assert.strictEqual(pickDefaultPrinterForMode(printers, 'usb'), 'EPSON L3250 Series (Copy 3)');
  assert.strictEqual(pickDefaultPrinterForMode(printers, 'lan'), 'HP Network Laser');

  const initialCfg = loadConfig(configPath);
  assert.strictEqual(initialCfg.setupCompleted, false);
  const savedCfg = saveConfig(configPath, { setupCompleted: true, connectionMode: 'usb', autoPrint: true });
  assert.strictEqual(savedCfg.connectionMode, 'usb');
  assert.strictEqual(loadConfig(configPath).setupCompleted, true);

  let currentCfg = savedCfg;
  const triggeredAutoPrints = [];
  const accessStore = createAccessAndLogStore({ dataDir: tempDir });

  const server = createPrintServer({
    uploadDir: tempDir,
    port: 0,
    autoDeleteDefault: true,
    accessStore,
    getAppConfig: () => currentCfg,
    updateAppConfig: async (updates) => {
      currentCfg = saveConfig(configPath, updates);
      return currentCfg;
    },
    onJobAdded: (job) => triggeredAutoPrints.push(job),
  });

  const { port, token } = await server.start();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 2. Session & offline asset routes
    const sessionRes = await fetch(`${baseUrl}/api/session`);
    assert.strictEqual(sessionRes.status, 200);
    const sessionData = await sessionRes.json();
    assert.strictEqual(sessionData.token, token);
    assert.ok(sessionData.qrDataUrl.startsWith('data:image/png;base64,'));

    for (const asset of ['/assets/pdf-lib.min.js', '/assets/pdfjs/pdf.min.mjs', '/assets/pdfjs/pdf.worker.min.mjs', '/assets/logo.svg', '/assets/logo.png', '/favicon.ico']) {
      const r = await fetch(`${baseUrl}${asset}`);
      assert.strictEqual(r.status, 200, `Expected 200 for ${asset}`);
    }

    // 3. Reject invalid token & spoofed/corrupted file magic bytes
    const badTokenForm = new FormData();
    badTokenForm.append('file', new Blob(['hello'], { type: 'image/png' }), 'bad.png');
    const badTokenRes = await fetch(`${baseUrl}/api/upload/wrongtoken`, { method: 'POST', body: badTokenForm });
    assert.strictEqual(badTokenRes.status, 403);

    const fakePngForm = new FormData();
    fakePngForm.append('file', new Blob(['NOT_A_PNG'], { type: 'image/png' }), 'fake.png');
    const fakePngRes = await fetch(`${baseUrl}/api/upload/${token}`, { method: 'POST', body: fakePngForm });
    assert.strictEqual(fakePngRes.status, 400);

    // 4. Accept valid PNG upload & trigger onJobAdded
    const goodForm = new FormData();
    goodForm.append(
      'file',
      new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')], { type: 'image/png' }),
      'test.png'
    );
    goodForm.append('colorMode', 'color');
    goodForm.append('copies', '2');
    goodForm.append('paperSize', 'Legal');
    goodForm.append('orientation', 'landscape');
    goodForm.append('pageRange', '1-2');
    goodForm.append('customerName', 'Test User');
    const goodRes = await fetch(`${baseUrl}/api/upload/${token}`, { method: 'POST', body: goodForm });
    assert.strictEqual(goodRes.status, 201);
    const { job } = await goodRes.json();
    assert.strictEqual(job.verified, true);
    assert.strictEqual(job.colorMode, 'color');
    assert.strictEqual(job.copies, 2);
    assert.strictEqual(job.paperSize, 'Legal');
    assert.strictEqual(job.orientation, 'landscape');
    assert.strictEqual(job.pageRange, '1-2');
    assert.strictEqual(job.pageMarginMm, 0, 'Page margin must default to 0mm (edge-to-edge full A4)');
    assert.strictEqual(job.duplex, false, 'Duplex must default to OFF (Single-Sided)');

    // 4b. Inline PATCH job update (quantity, paperSize, orientation)
    const patchRes = await fetch(`${baseUrl}/api/jobs/${job.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ copies: 5, paperSize: 'A5', orientation: 'portrait' }),
    });
    assert.strictEqual(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.strictEqual(patched.job.copies, 5);
    assert.strictEqual(patched.job.paperSize, 'A5');
    assert.strictEqual(patched.job.orientation, 'portrait');

    // 4c. Mobile customer portal serves cleanly with all 4 tool tabs & NO admin secrets
    const mobileRes = await fetch(`${baseUrl}/u/${token}`);
    assert.strictEqual(mobileRes.status, 200);
    const mobileHtml = await mobileRes.text();
    assert.ok(mobileHtml.includes('ID Card A4'));
    assert.ok(mobileHtml.includes('Passport'));
    assert.ok(mobileHtml.includes('Quantity (Copies)'));
    assert.ok(mobileHtml.includes('cropCanvas'));
    assert.ok(!mobileHtml.includes('profRzpKeySecret'));

    // 4d. Pricing, Secret Sanitization & Razorpay Payment Gate Verification
    const pubCfg = sanitizePublicConfig({
      razorpayKeyId: 'rzp_test_123',
      razorpayKeySecret: 'super_secret_xyz',
      ratePassport6: 35,
      ratePassport8: 45,
      ratePassport12: 60,
    });
    assert.strictEqual(pubCfg.razorpayKeySecret, undefined);
    assert.strictEqual(pubCfg.hasRazorpaySecret, true);
    assert.strictEqual(calculateJobAmountInr({ colorMode: 'bw', copies: 3, pageCount: 2, toolType: 'document' }, { rateBwPerPage: 2 }), 12);
    assert.strictEqual(calculateJobAmountInr({ copies: 2, toolType: 'passport', passportCount: 12 }, { ratePassport12: 60 }), 120);

    // Sign in Super Head Admin early so protected config/admin calls include verified JWT
    const superLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: SUPER_HEAD_ADMIN_EMAIL, password: '@Rajan2005' }),
    });
    assert.strictEqual(superLoginRes.status, 200);
    const superLoginData = await superLoginRes.json();
    assert.ok(superLoginData.token, 'JWT token must be issued on login');
    const adminAuthHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${superLoginData.token}`,
    };

    // Enable Razorpay gate and verify unpaid job does NOT trigger auto-print until HMAC verified
    const cfgRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({
        paymentMode: 'razorpay',
        razorpayKeyId: 'rzp_test_abc',
        razorpayKeySecret: 'secret_key_test',
        ratePassport8: 40,
      }),
    });
    assert.strictEqual(cfgRes.status, 200);

    const beforeUnpaidCount = triggeredAutoPrints.length;
    const unpaidForm = new FormData();
    unpaidForm.append(
      'file',
      new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')], { type: 'image/png' }),
      'passport.png'
    );
    unpaidForm.append('toolType', 'passport');
    unpaidForm.append('passportCount', '8');
    unpaidForm.append('copies', '1');
    const unpaidRes = await fetch(`${baseUrl}/api/upload/${token}`, { method: 'POST', body: unpaidForm });
    assert.strictEqual(unpaidRes.status, 201);
    const unpaidData = await unpaidRes.json();
    assert.strictEqual(unpaidData.paymentRequired, true);
    assert.strictEqual(unpaidData.job.status, 'awaiting_payment');
    assert.strictEqual(unpaidData.job.amountInr, 40);
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(triggeredAutoPrints.length, beforeUnpaidCount, 'Unpaid job must not auto-print');

    // Invalid signature rejected
    const badVerify = await fetch(`${baseUrl}/api/jobs/${unpaidData.job.id}/razorpay-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        razorpay_order_id: 'order_123',
        razorpay_payment_id: 'pay_456',
        razorpay_signature: 'invalid_sig',
      }),
    });
    assert.strictEqual(badVerify.status, 400);

    // Valid HMAC-SHA256 signature unlocks job & triggers auto-print
    const validSig = crypto
      .createHmac('sha256', 'secret_key_test')
      .update('order_123|pay_456')
      .digest('hex');
    assert.strictEqual(verifyRazorpaySignature('order_123', 'pay_456', validSig, 'secret_key_test'), true);

    const goodVerify = await fetch(`${baseUrl}/api/jobs/${unpaidData.job.id}/razorpay-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        razorpay_order_id: 'order_123',
        razorpay_payment_id: 'pay_456',
        razorpay_signature: validSig,
      }),
    });
    assert.strictEqual(goodVerify.status, 200);
    const verifiedData = await goodVerify.json();
    assert.strictEqual(verifiedData.job.paymentStatus, 'paid');
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(triggeredAutoPrints.length, beforeUnpaidCount + 1, 'Paid job must trigger auto-print');
    assert.strictEqual(triggeredAutoPrints[0].id, job.id);

    // 5. Image print-view renders properly with 0mm default margin
    const imgPrintView = await fetch(`${baseUrl}/api/jobs/${job.id}/print-view`);
    assert.strictEqual(imgPrintView.status, 200);
    const imgHtml = await imgPrintView.text();
    assert.ok(imgHtml.includes('__PRINT_READY__'));
    assert.ok(imgHtml.includes('margin: 0mm;'));
    assert.ok(imgHtml.includes(`/api/jobs/${job.id}/file`));

    // 6. Valid PDF upload & PDF.js print-view
    const pdfForm = new FormData();
    pdfForm.append('file', new Blob([Buffer.from('%PDF-1.4\n%%EOF\n')], { type: 'application/pdf' }), 'doc.pdf');
    const pdfRes = await fetch(`${baseUrl}/api/upload/${token}`, { method: 'POST', body: pdfForm });
    assert.strictEqual(pdfRes.status, 201);
    const { job: pdfJob } = await pdfRes.json();

    const pdfPrintView = await fetch(`${baseUrl}/api/jobs/${pdfJob.id}/print-view`);
    assert.strictEqual(pdfPrintView.status, 200);
    const pdfHtml = await pdfPrintView.text();
    assert.ok(pdfHtml.includes('/assets/pdfjs/pdf.min.mjs'));

    // 7. Marking printed auto-deletes file
    const printed = server.updateJobStatus(job.id, 'printed');
    assert.strictEqual(printed.status, 'printed');
    assert.strictEqual(printed.fileDeleted, true);
    const afterDeleteRes = await fetch(`${baseUrl}/api/jobs/${job.id}/file`);
    assert.strictEqual(afterDeleteRes.status, 404);

    // 8. Token rotation invalidates old token
    const rotRes = await fetch(`${baseUrl}/api/session/rotate`, { method: 'POST' });
    assert.strictEqual(rotRes.status, 200);
    const rotData = await rotRes.json();
    assert.notStrictEqual(rotData.token, token);

    // 8b. Closed-Access RBAC, Immutable Super Head Admin, Shop/Brand Name, Permanent QR & Audit Logs
    const regRes = await fetch(`${baseUrl}/api/auth/register`, { method: 'POST' });
    assert.strictEqual(regRes.status, 403);

    // Unauthenticated /api/admin/accounts must return 401
    const unauthAdminRes = await fetch(`${baseUrl}/api/admin/accounts`);
    assert.strictEqual(unauthAdminRes.status, 401);

    // Verify Super Head Admin properties & immutability protection
    assert.strictEqual(superLoginData.account.role, 'head_admin');
    assert.strictEqual(superLoginData.account.protected, true);
    assert.ok(superLoginData.account.shopQrToken);

    const blockSuper = await fetch(`${baseUrl}/api/admin/accounts/${superLoginData.account.id}`, {
      method: 'PATCH',
      headers: adminAuthHeaders,
      body: JSON.stringify({ status: 'blocked' }),
    });
    assert.strictEqual(blockSuper.status, 403);

    const delSuper = await fetch(`${baseUrl}/api/admin/accounts/${superLoginData.account.id}`, {
      method: 'DELETE',
      headers: adminAuthHeaders,
    });
    assert.strictEqual(delSuper.status, 403);

    // Push Global Update, Supabase status indicator & Test Supabase endpoint
    const pushRes = await fetch(`${baseUrl}/api/admin/push-update`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({ shopName: 'StudyKart', rateBwPerPage: 3 }),
    });
    assert.strictEqual(pushRes.status, 200);
    const pushData = await pushRes.json();
    assert.strictEqual(pushData.config.rateBwPerPage, 3);

    const supaStatusRes = await fetch(`${baseUrl}/api/admin/supabase-status`, { headers: adminAuthHeaders });
    assert.strictEqual(supaStatusRes.status, 200);
    const supaStatusData = await supaStatusRes.json();
    assert.ok('label' in supaStatusData);
    assert.strictEqual(supaStatusData.supabaseServiceKey, undefined);

    const supaTestRes = await fetch(`${baseUrl}/api/admin/test-supabase`, {
      method: 'POST',
      headers: adminAuthHeaders,
    });
    assert.strictEqual(supaTestRes.status, 400);
    const supaTestData = await supaTestRes.json();
    assert.strictEqual(supaTestData.ok, false);

    // Reject creating a second Head Admin & require Shop Name
    const secondHeadRes = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({ username: 'otheradmin', password: 'pw', role: 'head_admin', shopName: 'Shop' }),
    });
    assert.strictEqual(secondHeadRes.status, 400);

    const missingShopRes = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({ username: 'noshopuser', password: 'pw1234', role: 'standard_user' }),
    });
    assert.strictEqual(missingShopRes.status, 400);

    // Reject oversized >50KB Shop Logo
    const hugeLogo = `data:image/png;base64,${Buffer.alloc(55 * 1024).toString('base64')}`;
    const bigLogoRes = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({
        username: 'biglogo',
        password: 'pw1234',
        shopName: 'BigLogo Shop',
        shopLogo: hugeLogo,
      }),
    });
    assert.strictEqual(bigLogoRes.status, 400);

    // Desktop UI must be 100% English-only, not expose Super Head Admin email & serve full-screen routes
    const homeRes = await fetch(`${baseUrl}/`);
    assert.strictEqual(homeRes.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(homeRes.headers.get('x-powered-by'), null);
    const homeHtml = await homeRes.text();
    assert.ok(homeHtml.includes('Sign In to StudyKart'));
    assert.ok(homeHtml.includes('StudyKart Print QR — Counter &amp; Print Tools'));
    assert.ok(homeHtml.includes('/assets/logo.svg'));
    assert.ok(!homeHtml.includes('rabbit182005@gmail.com'));
    assert.ok(!/[\u0900-\u097F]/.test(homeHtml), 'Zero Hindi/Devanagari characters allowed in desktop HTML');
    const mobUiHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'upload.html'), 'utf8');
    assert.ok(mobUiHtml.includes('StudyKart Print QR — Customer Upload'));
    assert.ok(mobUiHtml.includes('/assets/logo.svg'));
    assert.ok(!/[\u0900-\u097F]/.test(mobUiHtml), 'Zero Hindi/Devanagari characters allowed in mobile HTML');
    assert.ok(
      homeHtml.includes(
        'Warning: You are about to reset your shop QR code. If you reset it, your old QR code will stop working immediately. You will need to download the new QR code and replace the printed/displayed QR at your shop to receive print commands.'
      )
    );
    for (const r of ['/profile', '/support', '/admin/dashboard', '/admin/users/test-id', '/admin/broadcast', '/admin/support']) {
      assert.strictEqual((await fetch(`${baseUrl}${r}`)).status, 200, `Expected 200 for ${r}`);
    }

    const validMiniLogo =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

    const accRes = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({
        username: 'student1',
        password: 'pin1234',
        role: 'standard_user',
        shopName: 'Rajan Print Hub',
        brandName: 'StudyKart Print QR',
        shopLogo: validMiniLogo,
        rateBw: 3,
        rateColor: 12,
        validDays: 10,
        creditsInr: 100,
      }),
    });
    assert.strictEqual(accRes.status, 201);
    const { account } = await accRes.json();
    assert.strictEqual(account.shopName, 'Rajan Print Hub');
    assert.strictEqual(account.brandName, 'StudyKart Print QR');
    assert.strictEqual(account.shopLogo, validMiniLogo);
    assert.ok(account.shopQrToken && account.shopQrToken.startsWith('sk_'));

    const loginOk = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'student1', password: 'pin1234' }),
    });
    assert.strictEqual(loginOk.status, 200);
    const studentLogin = await loginOk.json();
    const studentHeaders = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${studentLogin.token}`,
    };

    // Standard user must receive 403 Forbidden on /api/admin/* endpoints
    const studentAdminTry = await fetch(`${baseUrl}/api/admin/accounts`, { headers: studentHeaders });
    assert.strictEqual(studentAdminTry.status, 403);

    // Permanent QR code persists across session fetches & resolves shop branding
    const userSess1 = await (await fetch(`${baseUrl}/api/session`, { headers: studentHeaders })).json();
    const userSess2 = await (await fetch(`${baseUrl}/api/session`, { headers: studentHeaders })).json();
    assert.strictEqual(userSess1.token, account.shopQrToken);
    assert.strictEqual(userSess2.token, account.shopQrToken);
    assert.strictEqual(userSess1.shop.shopName, 'Rajan Print Hub');
    assert.strictEqual(userSess1.shop.brandName, 'StudyKart Print QR');

    // Resetting Shop QR Code invalidates the old permanent QR token immediately
    const resetQrRes = await fetch(`${baseUrl}/api/session/reset-qr`, {
      method: 'POST',
      headers: studentHeaders,
    });
    assert.strictEqual(resetQrRes.status, 200);
    const resetQrData = await resetQrRes.json();
    assert.notStrictEqual(resetQrData.token, account.shopQrToken);
    assert.strictEqual((await fetch(`${baseUrl}/u/${account.shopQrToken}`)).status, 403);
    assert.strictEqual((await fetch(`${baseUrl}/u/${resetQrData.token}`)).status, 200);

    await fetch(`${baseUrl}/api/admin/accounts/${account.id}`, {
      method: 'PATCH',
      headers: adminAuthHeaders,
      body: JSON.stringify({ status: 'suspended' }),
    });
    const loginSuspended = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'student1', password: 'pin1234' }),
    });
    assert.strictEqual(loginSuspended.status, 403);
    // Suspended account's QR must also immediately stop working
    assert.strictEqual((await fetch(`${baseUrl}/u/${resetQrData.token}`)).status, 403);

    await fetch(`${baseUrl}/api/admin/accounts/${account.id}`, {
      method: 'PATCH',
      headers: adminAuthHeaders,
      body: JSON.stringify({ status: 'active', shopName: 'Updated Print Studio', rateBw: 4 }),
    });
    const detailAfterPatch = await (
      await fetch(`${baseUrl}/api/admin/accounts/${account.id}`, { headers: adminAuthHeaders })
    ).json();
    assert.strictEqual(detailAfterPatch.account.shopName, 'Updated Print Studio');
    assert.strictEqual(detailAfterPatch.account.rateBw, 4);

    // Credit deduction & audit log on hardware error purge
    const credForm = new FormData();
    credForm.append(
      'file',
      new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')], { type: 'image/png' }),
      'cred.png'
    );
    credForm.append('toolType', 'passport');
    credForm.append('passportCount', '8');
    credForm.append('accountUsername', 'student1');
    const credUp = await fetch(`${baseUrl}/api/upload/${rotData.token}`, { method: 'POST', body: credForm });
    assert.strictEqual(credUp.status, 201);
    const { job: credJob } = await credUp.json();

    const payCredRes = await fetch(`${baseUrl}/api/jobs/${credJob.id}/pay-credits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'student1' }),
    });
    assert.strictEqual(payCredRes.status, 200);
    const payCredData = await payCredRes.json();
    assert.strictEqual(payCredData.remainingCredits, 60);

    const errStatus = server.updateJobStatus(credJob.id, 'error', 'Paper Out');
    assert.strictEqual(errStatus.fileDeleted, true);
    assert.ok(errStatus.purgedAt);

    const logsRes = await fetch(`${baseUrl}/api/admin/logs`, { headers: adminAuthHeaders });
    const logsData = await logsRes.json();
    assert.ok(logsData.logs.some((l) => l.id === credJob.id && l.status === 'error' && l.purgedAt));

    // 8c. Mobile Feature Visibility Controls + Server-Side Tool Enforcement + N-up Duplex Pricing
    const featPatch = await fetch(`${baseUrl}/api/profile`, {
      method: 'PATCH',
      headers: studentHeaders,
      body: JSON.stringify({ mobileFeatures: { smart_doc_enhancer: false, multi_page_nup: true } }),
    });
    assert.strictEqual(featPatch.status, 200);
    const featData = await featPatch.json();
    assert.strictEqual(featData.account.mobileFeatures.smart_doc_enhancer, false);

    // Disabled mobile feature (smart_doc_enhancer -> toolType 'enhancer') must be blocked on upload
    const blockedToolForm = new FormData();
    blockedToolForm.append(
      'file',
      new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')], { type: 'image/png' }),
      'enh.png'
    );
    blockedToolForm.append('toolType', 'enhancer');
    const blockedToolRes = await fetch(`${baseUrl}/api/upload/${resetQrData.token}`, {
      method: 'POST',
      body: blockedToolForm,
    });
    assert.strictEqual(blockedToolRes.status, 403);

    // N-up duplex cost formula check
    assert.strictEqual(
      calculateJobAmountInr(
        { colorMode: 'bw', duplex: true, pageCount: 8, copies: 1, toolType: 'nup' },
        { rateBwPerPage: 2, rateDuplexPerPage: 2 }
      ),
      8
    );

    // 8d. Terminal Heartbeats & Global Broadcasts
    const hbRes = await fetch(`${baseUrl}/api/terminal/heartbeat`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ terminalId: 'TERM-TEST-01', appVersion: '1.0.0' }),
    });
    assert.strictEqual(hbRes.status, 200);

    const hbListRes = await fetch(`${baseUrl}/api/admin/heartbeats`, { headers: adminAuthHeaders });
    assert.strictEqual(hbListRes.status, 200);
    const hbList = await hbListRes.json();
    assert.ok(hbList.heartbeats.some((h) => h.terminalId === 'TERM-TEST-01' && h.online === true));

    // Standard user must receive 403 trying to send a global broadcast
    const stdBroadcastTry = await fetch(`${baseUrl}/api/admin/broadcast`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ title: 'Unauthorized', message: 'Nope' }),
    });
    assert.strictEqual(stdBroadcastTry.status, 403);

    const bcRes = await fetch(`${baseUrl}/api/admin/broadcast`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({ title: 'Holiday Update', message: 'System updated cleanly.', targetScope: 'all' }),
    });
    assert.strictEqual(bcRes.status, 201);
    const activeBc = await (await fetch(`${baseUrl}/api/broadcasts/active`, { headers: studentHeaders })).json();
    assert.ok(activeBc.broadcasts.some((b) => b.title === 'Holiday Update'));

    // 8e. Support Chat & Unique Conversation ID (SK-SUP-YYYY-XXXX) + Reconfirmation Workflow
    const tCreateRes = await fetch(`${baseUrl}/api/support/tickets`, {
      method: 'POST',
      headers: studentHeaders,
      body: JSON.stringify({ subject: 'USB Printer Offline', message: 'Printer shows offline after cable reconnect.' }),
    });
    assert.strictEqual(tCreateRes.status, 201);
    const { ticket } = await tCreateRes.json();
    assert.ok(/^SK-SUP-\d{4}-\d{4}$/.test(ticket.conversationNo), `Invalid conversationNo: ${ticket.conversationNo}`);
    assert.strictEqual(ticket.status, 'open');

    // Second shop user cannot view first user's ticket
    const user2Res = await fetch(`${baseUrl}/api/admin/accounts`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({
        username: 'shopuser2',
        password: 'pin5678',
        role: 'standard_user',
        shopName: 'Second Shop',
      }),
    });
    assert.strictEqual(user2Res.status, 201);
    const login2 = await (
      await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'shopuser2', password: 'pin5678' }),
      })
    ).json();
    const user2Headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${login2.token}` };
    assert.strictEqual(
      (await fetch(`${baseUrl}/api/support/tickets/${ticket.id}`, { headers: user2Headers })).status,
      403
    );

    // Head Admin replies with screenshot attachment & requests reconfirmation
    const adminReplyRes = await fetch(`${baseUrl}/api/support/tickets/${ticket.id}/messages`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({
        message: 'Please click Refresh Connected Printers in Settings.',
        attachmentData: validMiniLogo,
      }),
    });
    assert.strictEqual(adminReplyRes.status, 201);
    const adminReplyData = await adminReplyRes.json();
    assert.strictEqual(adminReplyData.message.attachmentData, validMiniLogo);

    const reqReconfRes = await fetch(`${baseUrl}/api/support/tickets/${ticket.id}/status`, {
      method: 'PATCH',
      headers: adminAuthHeaders,
      body: JSON.stringify({ status: 'awaiting_reconfirm' }),
    });
    assert.strictEqual(reqReconfRes.status, 200);
    assert.strictEqual((await reqReconfRes.json()).ticket.status, 'awaiting_reconfirm');

    // User reopens once, then Head Admin resolves again and user confirms resolved
    const reopenRes = await fetch(`${baseUrl}/api/support/tickets/${ticket.id}/status`, {
      method: 'PATCH',
      headers: studentHeaders,
      body: JSON.stringify({ status: 'reopened' }),
    });
    assert.strictEqual(reopenRes.status, 200);
    assert.strictEqual((await reopenRes.json()).ticket.status, 'reopened');

    await fetch(`${baseUrl}/api/support/tickets/${ticket.id}/status`, {
      method: 'PATCH',
      headers: adminAuthHeaders,
      body: JSON.stringify({ status: 'awaiting_reconfirm' }),
    });
    const confirmRes = await fetch(`${baseUrl}/api/support/tickets/${ticket.id}/status`, {
      method: 'PATCH',
      headers: studentHeaders,
      body: JSON.stringify({ status: 'resolved' }),
    });
    assert.strictEqual(confirmRes.status, 200);
    const confirmedData = await confirmRes.json();
    assert.strictEqual(confirmedData.ticket.status, 'resolved');
    assert.ok(confirmedData.ticket.resolvedAt);

    // Head Admin Executive Dashboard stats (/api/admin/dashboard)
    assert.strictEqual((await fetch(`${baseUrl}/api/admin/dashboard`)).status, 401);
    assert.strictEqual((await fetch(`${baseUrl}/api/admin/dashboard`, { headers: studentHeaders })).status, 403);
    await fetch(`${baseUrl}/api/admin/accounts/${account.id}`, {
      method: 'PATCH',
      headers: adminAuthHeaders,
      body: JSON.stringify({ planFeeInr: 1000, paidAmountInr: 650 }),
    });
    const dashRes = await fetch(`${baseUrl}/api/admin/dashboard`, { headers: adminAuthHeaders });
    assert.strictEqual(dashRes.status, 200);
    const dashStats = await dashRes.json();
    assert.ok(dashStats.totalCustomers >= 2);
    assert.ok(dashStats.totalPaymentReceivedInr >= 650);
    assert.ok(dashStats.totalUpcomingBalanceInr >= 350);
    assert.ok(Array.isArray(dashStats.expiringSoonList));

    // UI verification checks: visible Support button in topbar, brand lock (no hide logo/sub toggles), no shortcuts card on Dashboard
    const indexHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(indexHtmlSrc.includes('id="btnTopbarSupport"'), 'Topbar must always include Support button');
    assert.ok(!indexHtmlSrc.includes('id="themeShowHeaderLogo"'), 'Logo hide toggle must be removed');
    assert.ok(!indexHtmlSrc.includes('id="themeShowHeaderSub"'), 'Subtitle hide toggle must be removed');
    assert.ok(!indexHtmlSrc.includes('id="dashShortcutsRow"'), 'Dashboard shortcuts card must be removed');
    assert.ok(indexHtmlSrc.includes('id="premiumExpiredModal"'), 'Premium Expired modal must exist');

    // Theme config persistence (White background saved and brand logo forced visible)
    const themeSaveRes = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({ theme: { canvasBg: '#FFFFFF', showHeaderLogo: false, showHeaderSubtitle: false } }),
    });
    assert.strictEqual(themeSaveRes.status, 200);
    const themeSavedCfg = (await themeSaveRes.json()).config;
    assert.strictEqual(themeSavedCfg.theme.canvasBg, '#FFFFFF');
    assert.strictEqual(themeSavedCfg.theme.showHeaderLogo, true);
    assert.strictEqual(themeSavedCfg.theme.showHeaderSubtitle, true);
    const cfgCheck = (await (await fetch(`${baseUrl}/api/config`, { headers: adminAuthHeaders })).json()).config;
    assert.strictEqual(cfgCheck.theme.canvasBg, '#FFFFFF');
    const studentCfgCheck = (await (await fetch(`${baseUrl}/api/config`, { headers: studentHeaders })).json()).config;
    assert.notStrictEqual(studentCfgCheck.theme.canvasBg, '#FFFFFF', 'Shop accounts must remain isolated from Head Admin theme');

    // Strict Multi-User Job & File Isolation (Shop A vs Head Admin)
    const isolatedForm = new FormData();
    isolatedForm.append(
      'file',
      new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')], { type: 'image/png' }),
      'aadhaar-front.png'
    );
    const studentLocalUpload = await fetch(`${baseUrl}/api/upload/local`, {
      method: 'POST',
      headers: { Authorization: studentHeaders.Authorization },
      body: isolatedForm,
    });
    assert.strictEqual(studentLocalUpload.status, 201);
    const isolatedJob = (await studentLocalUpload.json()).job;
    assert.strictEqual(isolatedJob.ownerAccountId, account.id);

    const adminJobsList = (await (await fetch(`${baseUrl}/api/jobs`, { headers: adminAuthHeaders })).json()).jobs;
    assert.ok(!adminJobsList.some((j) => j.id === isolatedJob.id), 'Head Admin must NOT see Shop user jobs');
    const crossFileRes = await fetch(`${baseUrl}/api/jobs/${isolatedJob.id}/file`, { headers: adminAuthHeaders });
    assert.strictEqual(crossFileRes.status, 403, 'Cross-account file access must return 403');
    const ownerFileRes = await fetch(`${baseUrl}/api/jobs/${isolatedJob.id}/file`, { headers: { Authorization: studentHeaders.Authorization } });
    assert.strictEqual(ownerFileRes.status, 200);

    // Subscription Expiry Lock, Admin Contact Config & Razorpay Self-Renewal
    await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({
        adminSupportPhone: '+91 9999900000',
        adminSupportUpi: 'admin@upi',
        subscriptionMonthlyFeeInr: 499,
        subscriptionRenewalDays: 30,
        subscriptionRazorpayEnabled: true,
        subscriptionRazorpayKeyId: 'rzp_sub_test',
        subscriptionRazorpayKeySecret: 'sub_secret_123',
      }),
    });
    await fetch(`${baseUrl}/api/admin/accounts/${account.id}`, {
      method: 'PATCH',
      headers: adminAuthHeaders,
      body: JSON.stringify({ validUntil: new Date(Date.now() - 86400000).toISOString() }),
    });

    // Previously issued active JWT must immediately be blocked once validUntil expires
    const lockedJobsRes = await fetch(`${baseUrl}/api/jobs`, { headers: studentHeaders });
    assert.strictEqual(lockedJobsRes.status, 403);
    assert.strictEqual((await lockedJobsRes.json()).expired, true);

    const lockedUploadForm = new FormData();
    lockedUploadForm.append(
      'file',
      new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')], { type: 'image/png' }),
      'blocked.png'
    );
    const lockedUploadRes = await fetch(`${baseUrl}/api/upload/local`, {
      method: 'POST',
      headers: { Authorization: studentHeaders.Authorization },
      body: lockedUploadForm,
    });
    assert.strictEqual(lockedUploadRes.status, 403);

    // Expired login returns 402 with renewalToken & Head Admin contact details
    const expLoginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: account.username, password: 'pin1234' }),
    });
    assert.strictEqual(expLoginRes.status, 402);
    const expLoginData = await expLoginRes.json();
    assert.strictEqual(expLoginData.expired, true);
    assert.ok(expLoginData.renewalToken);
    assert.strictEqual(expLoginData.renewalInfo.adminContact.phone, '+91 9999900000');
    assert.strictEqual(expLoginData.renewalInfo.razorpayEnabled, true);

    // renewalToken must NOT grant access to /api/profile or /api/jobs
    const renewBypass = await fetch(`${baseUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${expLoginData.renewalToken}` },
    });
    assert.strictEqual(renewBypass.status, 401);

    // Verified Razorpay payment reactivates & extends validity by 30 days automatically
    const subSig = crypto
      .createHmac('sha256', 'sub_secret_123')
      .update('order_sub_1|pay_sub_1')
      .digest('hex');
    const subVerifyRes = await fetch(`${baseUrl}/api/subscription/razorpay-verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        renewalToken: expLoginData.renewalToken,
        razorpay_order_id: 'order_sub_1',
        razorpay_payment_id: 'pay_sub_1',
        razorpay_signature: subSig,
      }),
    });
    assert.strictEqual(subVerifyRes.status, 200);
    const subVerifyData = await subVerifyRes.json();
    assert.strictEqual(subVerifyData.verified, true);
    assert.strictEqual(subVerifyData.addedDays, 30);
    assert.ok(new Date(subVerifyData.account.validUntil).getTime() > Date.now() + 25 * 86400000);
    const unlockedProf = await fetch(`${baseUrl}/api/profile`, {
      headers: { Authorization: `Bearer ${subVerifyData.token}` },
    });
    assert.strictEqual(unlockedProf.status, 200);

    // Profile Row Format & Built-in App Version / OTA Update System + Manual UPI Renewal Queue
    assert.ok(indexHtmlSrc.includes('class="prof-row-list"'), 'Profile must use Row Format menu list');
    assert.ok(indexHtmlSrc.includes('id="profTabVersion"'), 'Version Management row must exist inside Profile');
    assert.ok(indexHtmlSrc.includes('id="appVersionPill"'), 'Version badge must exist inside Profile Version row');
    assert.ok(indexHtmlSrc.includes('id="admRenewalRequestsBody"'), 'Head Admin Manual UPI Renewal Approval table must exist');
    assert.ok(indexHtmlSrc.includes('id="btnExpSubmitManualConfirm"'), 'Expired screen manual payment confirmation button must exist');

    // Manual UPI Renewal Request -> Head Admin Confirm & +45d Date Extend
    await fetch(`${baseUrl}/api/admin/accounts/${account.id}`, {
      method: 'PATCH',
      headers: adminAuthHeaders,
      body: JSON.stringify({ validUntil: new Date(Date.now() - 86400000).toISOString() }),
    });
    const expLogin2 = await (await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: account.username, password: 'pin1234' }),
    })).json();
    const manualSubRes = await fetch(`${baseUrl}/api/subscription/manual-confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ renewalToken: expLogin2.renewalToken, utrRef: 'UTR99887766' }),
    });
    assert.strictEqual(manualSubRes.status, 200);
    const manualReq = (await manualSubRes.json()).request;
    assert.strictEqual(manualReq.status, 'pending');
    assert.strictEqual(manualReq.utrRef, 'UTR99887766');

    assert.strictEqual((await fetch(`${baseUrl}/api/admin/renewal-requests`, { headers: studentHeaders })).status, 403);
    const reqListRes = await fetch(`${baseUrl}/api/admin/renewal-requests?status=pending`, { headers: adminAuthHeaders });
    assert.strictEqual(reqListRes.status, 200);
    assert.ok((await reqListRes.json()).requests.some((r) => r.id === manualReq.id));

    const approveRes = await fetch(`${baseUrl}/api/admin/renewal-requests/${manualReq.id}/review`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({ action: 'approve', extendDays: 45 }),
    });
    assert.strictEqual(approveRes.status, 200);
    const approveData = await approveRes.json();
    assert.strictEqual(approveData.request.status, 'approved');
    assert.strictEqual(approveData.request.renewalDays, 45);
    assert.ok(new Date(approveData.account.validUntil).getTime() > Date.now() + 40 * 86400000);

    const statusUnlock = await (await fetch(`${baseUrl}/api/subscription/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ renewalToken: expLogin2.renewalToken }),
    })).json();
    assert.strictEqual(statusUnlock.active, true);
    assert.ok(statusUnlock.token);

    const pushVerRes = await fetch(`${baseUrl}/api/admin/push-update`, {
      method: 'POST',
      headers: adminAuthHeaders,
      body: JSON.stringify({ latestAppVersion: '1.0.1', updateReleaseNotes: 'Added OTA Update & Menu Drawer' }),
    });
    assert.strictEqual(pushVerRes.status, 200);
    const verCheck1 = await (await fetch(`${baseUrl}/api/app/version`)).json();
    assert.strictEqual(verCheck1.currentVersion, '1.0.0');
    assert.strictEqual(verCheck1.latestVersion, '1.0.1');
    assert.strictEqual(verCheck1.updateAvailable, true);
    assert.strictEqual(verCheck1.releaseNotes, 'Added OTA Update & Menu Drawer');
    assert.ok(Array.isArray(verCheck1.history) && verCheck1.history.some((h) => h.version === '1.0.1'));
    assert.ok(indexHtmlSrc.includes('id="verHistoryList"'), 'Version history list must exist inside Profile');
    assert.ok(mobUiHtml.includes('id="fMarginMm"') && mobUiHtml.includes('id="mPdfMarginMm"'), 'Mobile margin controls must exist');
    assert.ok(mobUiHtml.includes('id="btnSaveUpiQr"') && mobUiHtml.includes('id="btnCopyUpiId"'), 'Mobile UPI Save QR / Copy UPI buttons must exist');

    const applyVerRes = await fetch(`${baseUrl}/api/app/apply-update`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${subVerifyData.token}` },
    });
    assert.strictEqual(applyVerRes.status, 200);
    const applyVerData = await applyVerRes.json();
    assert.strictEqual(applyVerData.appliedVersion, '1.0.1');
    assert.strictEqual(applyVerData.appVersion.updateAvailable, false);

    // Custom Passport Photo Count (Admin Approval Gate) + Cropper & 5-Per-Row A4 UI Checks
    const stylesCssSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
    const appJsSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    assert.ok(indexHtmlSrc.includes('id="localQuickUpload"') && indexHtmlSrc.includes('id="btnSoundAlertBell"') && indexHtmlSrc.includes('class="support-composer-bar"'), 'Support composer, Bell icon, and + Add Local File UI must exist');
    assert.ok(stylesCssSrc.includes('.bell-toggle-btn') && stylesCssSrc.includes('.support-pane-card'), 'Polished Support and Bell CSS styles must exist');
    assert.ok(mobUiHtml.includes('id="mobileFileDropzone"') && mobUiHtml.includes('id="mPassCustomWrap"'), 'Mobile polished dropzone and custom passport wrapper must exist');
    assert.ok(appJsSrc.includes("deskCrop.side = 'passport'") && appJsSrc.includes("if (sheet === 'A4') {\n    const cols = 5;") || appJsSrc.includes("if (sheet === 'A4') {\r\n    const cols = 5;"), 'Desktop passport cropper and 5-column A4 grid must be wired');
    assert.ok(mobUiHtml.includes("mIdCrop.side = 'passport'") && mobUiHtml.includes('const cols = 5;'), 'Mobile passport cropper and 5-column A4 grid must be wired');

    const freshAccRes = await fetch(`${baseUrl}/api/admin/accounts/${account.id}`, { headers: adminAuthHeaders });
    const freshAcc = (await freshAccRes.json()).account;
    assert.strictEqual(freshAcc.mobileFeatures.custom_passport_count, false, 'custom_passport_count must default to false');

    const samplePassPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64'
    );

    // Preset 5-photo single A4 row succeeds even before custom_passport_count approval (Rate: 25)
    const passFormPreset5 = new FormData();
    passFormPreset5.append('file', new Blob([samplePassPng], { type: 'image/png' }), 'pass5.png');
    passFormPreset5.append('toolType', 'passport');
    passFormPreset5.append('passportCount', '5');
    passFormPreset5.append('paperSize', 'A4');
    const preset5Res = await fetch(`${baseUrl}/api/upload/${freshAcc.shopQrToken}`, { method: 'POST', body: passFormPreset5 });
    assert.strictEqual(preset5Res.status, 201);
    const preset5Data = await preset5Res.json();
    assert.strictEqual(preset5Data.job.amountInr, 25);

    // Unapproved custom passport upload must return 403
    const passFormDenied = new FormData();
    passFormDenied.append('file', new Blob([samplePassPng], { type: 'image/png' }), 'pass.png');
    passFormDenied.append('toolType', 'passport');
    passFormDenied.append('passportCount', '17');
    passFormDenied.append('passportCustom', 'true');
    passFormDenied.append('paperSize', 'A4');
    const deniedCustomRes = await fetch(`${baseUrl}/api/upload/${freshAcc.shopQrToken}`, { method: 'POST', body: passFormDenied });
    assert.strictEqual(deniedCustomRes.status, 403);

    // Admin approves custom_passport_count -> mobile session reflects it & custom count upload succeeds with dynamic pricing
    const toggleCustomRes = await fetch(`${baseUrl}/api/admin/accounts/${account.id}`, {
      method: 'PATCH',
      headers: adminAuthHeaders,
      body: JSON.stringify({
        mobileFeatures: { ...freshAcc.mobileFeatures, custom_passport_count: true },
      }),
    });
    assert.strictEqual(toggleCustomRes.status, 200);
    const updatedSes = await (await fetch(`${baseUrl}/api/session?token=${encodeURIComponent(freshAcc.shopQrToken)}`)).json();
    assert.strictEqual(updatedSes.mobileFeatures.custom_passport_count, true);

    const passFormOk = new FormData();
    passFormOk.append('file', new Blob([samplePassPng], { type: 'image/png' }), 'pass-custom.png');
    passFormOk.append('toolType', 'passport');
    passFormOk.append('passportCount', '17');
    passFormOk.append('passportCustom', 'true');
    passFormOk.append('paperSize', 'A4');
    const allowedCustomRes = await fetch(`${baseUrl}/api/upload/${freshAcc.shopQrToken}`, { method: 'POST', body: passFormOk });
    assert.strictEqual(allowedCustomRes.status, 201);
    const allowedCustomData = await allowedCustomRes.json();
    assert.strictEqual(allowedCustomData.job.amountInr, 85);

    // Per-Account Complete Isolation + Duplex Toggle Persistence (No cross-ID leak, No ON/OFF snap-back)
    assert.ok(appJsSrc.includes("getElementById('defaultDuplexToggle').addEventListener('change'"), 'defaultDuplexToggle must save immediately on change');
    assert.ok(appJsSrc.includes('if (!state.authToken && window.electronAPI?.getConfig'), '6s loadPrinters poll must NOT overwrite authenticated user config');
    const shopAHdrs = { Authorization: `Bearer ${subVerifyData.token}`, 'Content-Type': 'application/json' };
    const shopACfgSave = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: shopAHdrs,
      body: JSON.stringify({
        defaultDuplex: true,
        rateBwPerPage: 7,
        upiId: 'shop-isolated@upi',
        paymentMode: 'upi',
        theme: { fontFamily: 'Mono', primaryColor: '#dc2626' },
      }),
    });
    assert.strictEqual(shopACfgSave.status, 200);
    const shopAData = await shopACfgSave.json();
    assert.strictEqual(shopAData.config.defaultDuplex, true);
    assert.strictEqual(shopAData.config.theme.fontFamily, 'Mono');
    assert.strictEqual(shopAData.config.rateBwPerPage, 7);

    // Turning defaultDuplex OFF must stay OFF cleanly
    const shopADuplexOff = await fetch(`${baseUrl}/api/config`, {
      method: 'POST',
      headers: shopAHdrs,
      body: JSON.stringify({ defaultDuplex: false }),
    });
    assert.strictEqual(shopADuplexOff.status, 200);
    const shopAVerifyGet = await (await fetch(`${baseUrl}/api/config`, { headers: { Authorization: `Bearer ${subVerifyData.token}` } })).json();
    assert.strictEqual(shopAVerifyGet.config.defaultDuplex, false, 'defaultDuplex must stay OFF after toggle');
    assert.strictEqual(shopAVerifyGet.config.theme.fontFamily, 'Mono', 'Account A font must remain persisted');

    // Head Admin & other accounts must NOT inherit Account A font, color, duplex, or UPI settings!
    const adminCfgRes = await (await fetch(`${baseUrl}/api/config`, { headers: adminAuthHeaders })).json();
    assert.notStrictEqual(adminCfgRes.config.theme.fontFamily, 'Mono', 'Other IDs must stay isolated from Account A font');
    assert.notStrictEqual(adminCfgRes.config.theme.primaryColor, '#dc2626', 'Other IDs must stay isolated from Account A color');
    assert.notStrictEqual(adminCfgRes.config.upiId, 'shop-isolated@upi', 'Other IDs must stay isolated from Account A UPI');
    const shopASesPub = await (await fetch(`${baseUrl}/api/session?token=${encodeURIComponent(freshAcc.shopQrToken)}`)).json();
    assert.strictEqual(shopASesPub.config.theme.fontFamily, 'Mono');
    assert.strictEqual(shopASesPub.config.defaultDuplex, false);

    // Header Online/Offline pill accuracy & /api/printers fallback
    const printersRes = await fetch(`${baseUrl}/api/printers`);
    assert.strictEqual(printersRes.status, 200);
    assert.ok(Array.isArray((await printersRes.json()).printers));
    assert.ok(appJsSrc.includes('findConnectedPhysicalPrinter'), 'Status pill must detect connected physical USB/LAN printers automatically');
    assert.ok(appJsSrc.includes('state.sseHealthy === false'), 'Status pill must show Offline on network/server connection error');

    // Brute-force login rate limiting (must return 429 after 8 failed attempts)
    for (let i = 0; i < 8; i++) {
      await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'student1', password: 'wrong-password' }),
      });
    }
    const rateLimited = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'student1', password: 'wrong-password' }),
    });
    assert.strictEqual(rateLimited.status, 429);

    // Large 12MB+ PDF Upload + Internal Spool Print-View Access + PDF Margin PATCH + Live Margin Preview Checks
    const winPrinterSrc = fs.readFileSync(path.join(__dirname, '..', 'win-printer.js'), 'utf8');
    assert.ok(winPrinterSrc.includes('OriginAtMargins = $false') && winPrinterSrc.includes('$pb = $e.PageBounds'), 'Spooler must use full PageBounds instead of 1-inch default MarginBounds');
    assert.ok(mobUiHtml.includes('id="fMarginPreview"') && mobUiHtml.includes('id="mPdfMarginPreview"') && mobUiHtml.includes('Nano Margin'), 'Mobile live margin preview boxes must exist');
    assert.ok(appJsSrc.includes('renderDeskMarginPreview') && appJsSrc.includes('data-field="pageMarginMm"'), 'Desktop live margin preview and inline margin control must exist');

    const padChunk = Buffer.alloc(12 * 1024 * 1024, 0x20);
    const bigPdfBuf = Buffer.concat([
      Buffer.from('%PDF-1.4\n%StudyKart-BigPdf\n'),
      padChunk,
      Buffer.from('\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Count 1 /Kids [3 0 R] >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj\n%%EOF'),
    ]);
    const bigPdfForm = new FormData();
    bigPdfForm.append('file', new Blob([bigPdfBuf], { type: 'application/pdf' }), 'large-notes-12mb.pdf');
    bigPdfForm.append('pageMarginMm', '8');
    bigPdfForm.append('paperSize', 'A4');
    const bigPdfUpRes = await fetch(`${baseUrl}/api/upload/${freshAcc.shopQrToken}`, { method: 'POST', body: bigPdfForm });
    assert.strictEqual(bigPdfUpRes.status, 201, '12MB PDF upload must succeed cleanly');
    const bigPdfJob = (await bigPdfUpRes.json()).job;
    assert.strictEqual(bigPdfJob.pageMarginMm, 8);

    const deniedPrintView = await fetch(`${baseUrl}/api/jobs/${bigPdfJob.id}/print-view?spool=1`);
    assert.strictEqual(deniedPrintView.status, 403, 'Print view without owner token or internalKey must return 403');
    const internalPrintView = await fetch(
      `${baseUrl}/api/jobs/${bigPdfJob.id}/print-view?spool=1&internalKey=${encodeURIComponent(server.internalPrintKey)}`
    );
    assert.strictEqual(internalPrintView.status, 200, 'Electron internal print view with internalPrintKey must succeed for shop-owned jobs');
    const internalHtml = await internalPrintView.text();
    assert.ok(internalHtml.includes('size: A4 portrait; margin: 8mm;') && internalHtml.includes("toDataURL('image/jpeg'"));

    const patchMarginRes = await fetch(`${baseUrl}/api/jobs/${bigPdfJob.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${subVerifyData.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageMarginMm: 0 }),
    });
    assert.strictEqual(patchMarginRes.status, 200);
    assert.strictEqual((await patchMarginRes.json()).job.pageMarginMm, 0);
    const zeroMarginView = await (
      await fetch(`${baseUrl}/api/jobs/${bigPdfJob.id}/print-view?internalKey=${encodeURIComponent(server.internalPrintKey)}`)
    ).text();
    assert.ok(zeroMarginView.includes('@page { margin: 0mm; }') || zeroMarginView.includes('margin: 0mm;'));

    // Landscape Orientation Support (Print View CSS + Desktop/Mobile Previews + Auto-Print + Windows Spooler)
    const mainJsSrc = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    const latestIndexHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const latestMobHtmlSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'upload.html'), 'utf8');
    assert.ok(mainJsSrc.includes("orientation: job.orientation || 'portrait'"), 'handleVerifiedUpload must forward job orientation');
    assert.ok(mainJsSrc.includes('landscape: dialogLandscape'), 'Print dialog must pass landscape orientation');
    assert.ok(winPrinterSrc.includes('QueryPageSettings') && winPrinterSrc.includes('Rotate90FlipNone'), 'Windows spooler must lock Landscape on QueryPageSettings & guard stubborn drivers');
    assert.ok(latestIndexHtmlSrc.includes('id="pdfOrientation"'), 'Desktop Image-to-PDF must include Orientation select');
    assert.ok(latestMobHtmlSrc.includes('id="mPdfOrient"') && latestMobHtmlSrc.includes("isLand ? '297 / 210'"), 'Mobile portal must render landscape preview sheet ratios');

    const patchLandRes = await fetch(`${baseUrl}/api/jobs/${bigPdfJob.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${subVerifyData.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ orientation: 'landscape' }),
    });
    assert.strictEqual(patchLandRes.status, 200);
    assert.strictEqual((await patchLandRes.json()).job.orientation, 'landscape');
    const landPrintView = await (
      await fetch(`${baseUrl}/api/jobs/${bigPdfJob.id}/print-view?internalKey=${encodeURIComponent(server.internalPrintKey)}`)
    ).text();
    assert.ok(landPrintView.includes('size: A4 landscape;') && landPrintView.includes('aspect-ratio: 297 / 210;'), 'Print-view preview and @page must use A4 landscape');

    // Cross-Laptop Two-Way Supabase Sync (PGRST204 Schema Fallback + Laptop B Pull on Login) + Packaging Checks
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'build', 'icon.ico')), 'StudyKart Windows icon.ico must exist');
    const pkgJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    assert.ok(pkgJson.author && pkgJson.build?.win?.publisherName === 'StudyKart Print QR', 'Windows PE metadata must define publisher and author');
    assert.ok(Array.isArray(pkgJson.build?.extraResources) && pkgJson.build.extraResources.some((r) => r.from === 'build/runtime-env'), 'Installer must bundle runtime-env resources');
    const nshSrc = fs.readFileSync(path.join(__dirname, '..', 'build', 'installer.nsh'), 'utf8');
    assert.ok(nshSrc.includes('IfNot') && nshSrc.includes('FileExists'), 'installer.nsh must not overwrite existing config.json');

    const http = require('http');
    const remoteRows = new Map();
    const remoteMeta = {};
    const mockSupaSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url.startsWith('/rest/v1/accounts')) {
          if (req.method === 'POST' || req.method === 'PATCH') {
            const parsed = JSON.parse(body || '{}');
            if ('mobile_features' in parsed) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ code: 'PGRST204', message: "Could not find the 'mobile_features' column of 'accounts' in the schema cache" }));
            }
            const uKey = parsed.username || new URL('http://x' + req.url).searchParams.get('username')?.replace(/^eq\./, '');
            remoteRows.set(uKey, { ...(remoteRows.get(uKey) || {}), ...parsed });
            res.statusCode = 200;
            return res.end(JSON.stringify([remoteRows.get(uKey)]));
          }
          const qUser = new URL('http://x' + req.url).searchParams.get('username')?.replace(/^eq\./, '');
          const out = qUser ? (remoteRows.has(qUser) ? [remoteRows.get(qUser)] : []) : Array.from(remoteRows.values());
          return res.end(JSON.stringify(out));
        }
        if (req.url.startsWith('/rest/v1/global_config')) {
          if (req.method === 'POST' || req.method === 'PATCH') {
            const parsed = JSON.parse(body || '{}');
            if (parsed.id === 'account_meta' && parsed.payload) Object.assign(remoteMeta, parsed.payload);
            return res.end(JSON.stringify([parsed]));
          }
          return res.end(JSON.stringify([{ id: 'account_meta', payload: remoteMeta }]));
        }
        res.end('[]');
      });
    });
    await new Promise((r) => mockSupaSrv.listen(0, '127.0.0.1', r));
    try {
      const mockSupaUrl = `http://127.0.0.1:${mockSupaSrv.address().port}`;
      const dirLaptopA = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-pc-a-'));
      const dirLaptopB = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-pc-b-'));
      const storeA = createAccessAndLogStore({ dataDir: dirLaptopA, getSupabaseConfig: () => ({ supabaseUrl: mockSupaUrl, supabaseServiceKey: 'test-srv-key' }) });
      await storeA.createAccount({ username: 'subhash_test@studykart.com', password: 'subhash_pass_123', shopName: 'Subhash Print Shop', rateBw: 3 });
      assert.ok(remoteRows.has('subhash_test@studykart.com'), 'PGRST204 missing column must auto-strip and still sync account to cloud');

      const storeB = createAccessAndLogStore({ dataDir: dirLaptopB, getSupabaseConfig: () => ({ supabaseUrl: mockSupaUrl, supabaseServiceKey: 'test-srv-key' }) });
      const loginOnB = await storeB.authenticateAsync('subhash_test@studykart.com', 'subhash_pass_123');
      assert.strictEqual(loginOnB.ok, true, 'Laptop B must pull account from cloud and sign in seamlessly');
      assert.strictEqual(loginOnB.account.shopName, 'Subhash Print Shop');
      assert.strictEqual(loginOnB.account.rateBw, 3);
      fs.rmSync(dirLaptopA, { recursive: true, force: true });
      fs.rmSync(dirLaptopB, { recursive: true, force: true });
    } finally {
      mockSupaSrv.close();
    }

    // 9. Native Windows PrintDocument spooler test (Zero/Nano Margin 0mm + Custom 8mm Margin + Landscape using Microsoft Print to PDF)
    if (process.platform === 'win32') {
      const tinyPng = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
        'base64'
      );
      const testImgPath = path.join(tempDir, 'spool-test.png');
      const testOutPdf = path.join(tempDir, 'spool-out.pdf');
      const testOutPdf8 = path.join(tempDir, 'spool-out-8mm.pdf');
      const testOutPdfLand = path.join(tempDir, 'spool-out-landscape.pdf');
      fs.writeFileSync(testImgPath, tinyPng);

      const spoolRes = await printImagesToWindowsPrinter({
        imagePaths: [testImgPath],
        printerName: 'Microsoft Print to PDF',
        copies: 1,
        colorMode: 'color',
        paperSize: 'A4',
        pageMarginMm: 0,
        printToFilePath: testOutPdf,
      });
      assert.strictEqual(spoolRes.success, true, `Spooler 0mm failed: ${spoolRes.error}`);
      assert.ok(fs.existsSync(testOutPdf) && fs.statSync(testOutPdf).size > 0);

      const spoolRes8 = await printImagesToWindowsPrinter({
        imagePaths: [testImgPath],
        printerName: 'Microsoft Print to PDF',
        copies: 1,
        colorMode: 'bw',
        paperSize: 'A4',
        pageMarginMm: 8,
        printToFilePath: testOutPdf8,
      });
      assert.strictEqual(spoolRes8.success, true, `Spooler 8mm failed: ${spoolRes8.error}`);
      assert.ok(fs.existsSync(testOutPdf8) && fs.statSync(testOutPdf8).size > 0);

      const spoolResLand = await printImagesToWindowsPrinter({
        imagePaths: [testImgPath],
        printerName: 'Microsoft Print to PDF',
        copies: 1,
        colorMode: 'color',
        paperSize: 'A4',
        orientation: 'landscape',
        pageMarginMm: 0,
        printToFilePath: testOutPdfLand,
      });
      assert.strictEqual(spoolResLand.success, true, `Spooler landscape failed: ${spoolResLand.error}`);
      assert.ok(fs.existsSync(testOutPdfLand) && fs.statSync(testOutPdfLand).size > 0);
    }

    // 14. Cloud Web Server & Railway Proxy HTTPS Session Test
    {
      const { startWebServer } = require('../web-server');
      const webTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'studykart-web-test-'));
      const webSrv = await startWebServer({ port: 0, dataDir: webTemp });
      try {
        const healthRes = await fetch(`http://127.0.0.1:${webSrv.port}/health`);
        assert.strictEqual(healthRes.status, 200);
        const healthBody = await healthRes.json();
        assert.strictEqual(healthBody.ok, true);
        assert.strictEqual(healthBody.mode, 'cloud');

        const printersRes = await fetch(`http://127.0.0.1:${webSrv.port}/api/printers`);
        assert.strictEqual(printersRes.status, 200);
        const printersBody = await printersRes.json();
        assert.strictEqual(printersBody.cloudMode, true);

        const proxySessionRes = await fetch(`http://127.0.0.1:${webSrv.port}/api/session`, {
          headers: {
            'x-forwarded-host': 'studykart-print-production.up.railway.app',
            'x-forwarded-proto': 'https',
          },
        });
        assert.strictEqual(proxySessionRes.status, 200);
        const proxySessionBody = await proxySessionRes.json();
        assert.ok(
          proxySessionBody.uploadUrl.startsWith('https://studykart-print-production.up.railway.app/u/'),
          `Expected HTTPS forwarded uploadUrl, got ${proxySessionBody.uploadUrl}`
        );
      } finally {
        await webSrv.stop();
        fs.rmSync(webTemp, { recursive: true, force: true });
      }
    }

    // 15. Mobile Invoice Download Toggle & Refresh/Restart/Supabase Persistence Tests
    {
      const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-invoice-persist-'));
      try {
        // 15a. Fresh store defaults invoice_download to true and persists Profile + Admin toggles across server restarts
        const store1 = createAccessAndLogStore({ dataDir: persistDir });
        assert.strictEqual(store1.DEFAULT_MOBILE_FEATURES.invoice_download, true, 'invoice_download must default to true');
        const srv1 = createPrintServer({
          uploadDir: persistDir,
          port: 0,
          accessStore: store1,
          getAppConfig: () => ({ setupCompleted: true, jwtSecret: 'persist-test-jwt-secret' }),
        });
        const started1 = await srv1.start();
        const url1 = `http://127.0.0.1:${started1.port}`;
        let headToken = '';
        let shopAccId = '';
        let shopQrToken = '';
        let shopToken = '';

        try {
          const headLogin = await (
            await fetch(`${url1}/api/auth/login`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username: SUPER_HEAD_ADMIN_EMAIL, password: '@Rajan2005' }),
            })
          ).json();
          headToken = headLogin.token;
          assert.strictEqual(headLogin.account.mobileFeatures.invoice_download, true);

          // Listen to SSE mobile_features_updated on Head Admin portal
          const sseCtrl = new AbortController();
          const sseEvents = [];
          const sseRes = await fetch(
            `${url1}/api/events?portalToken=${encodeURIComponent(headLogin.account.shopQrToken)}`,
            { signal: sseCtrl.signal }
          );
          const sseReader = sseRes.body.getReader();
          const readSseLoop = (async () => {
            const dec = new TextDecoder();
            let buf = '';
            while (true) {
              const { value, done } = await sseReader.read().catch(() => ({ done: true }));
              if (done) break;
              buf += dec.decode(value, { stream: true });
              const chunks = buf.split('\n\n');
              buf = chunks.pop() || '';
              for (const c of chunks) {
                if (c.includes('event: mobile_features_updated')) {
                  const dataLine = c.split('\n').find((l) => l.startsWith('data: '));
                  if (dataLine) sseEvents.push(JSON.parse(dataLine.slice(6)));
                }
              }
            }
          })();

          // Toggle invoice_download OFF via PATCH /api/profile
          const profOffRes = await fetch(`${url1}/api/profile`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${headToken}` },
            body: JSON.stringify({
              mobileFeatures: { ...headLogin.account.mobileFeatures, invoice_download: false, smart_doc_enhancer: false },
            }),
          });
          assert.strictEqual(profOffRes.status, 200);
          const profOffData = await profOffRes.json();
          assert.strictEqual(profOffData.account.mobileFeatures.invoice_download, false);
          assert.strictEqual(profOffData.account.mobileFeatures.smart_doc_enhancer, false);

          await new Promise((r) => setTimeout(r, 40));
          sseCtrl.abort();
          await readSseLoop.catch(() => {});
          assert.ok(
            sseEvents.some((ev) => ev.mobileFeatures?.invoice_download === false),
            'PATCH /api/profile must broadcast mobile_features_updated with invoice_download: false'
          );

          // Verify GET /api/profile, GET /api/auth/me, and GET /api/session reflect OFF state with no-store
          const meRes = await fetch(`${url1}/api/auth/me`, { headers: { Authorization: `Bearer ${headToken}` } });
          assert.strictEqual(meRes.headers.get('cache-control'), 'no-store');
          assert.strictEqual((await meRes.json()).account.mobileFeatures.invoice_download, false);

          const headSess = await (
            await fetch(`${url1}/api/session?token=${encodeURIComponent(headLogin.account.shopQrToken)}`)
          ).json();
          assert.strictEqual(headSess.mobileFeatures.invoice_download, false);

          // Create a shop user and toggle invoice_download OFF via Head Admin PATCH /api/admin/accounts/:id
          const createdShop = await (
            await fetch(`${url1}/api/admin/accounts`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${headToken}` },
              body: JSON.stringify({
                username: 'invoice_shop@studykart.com',
                password: 'shop_pass_123',
                shopName: 'Invoice Test Shop',
              }),
            })
          ).json();
          shopAccId = createdShop.account.id;
          shopQrToken = createdShop.account.shopQrToken;

          const shopLogin = await (
            await fetch(`${url1}/api/auth/login`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username: 'invoice_shop@studykart.com', password: 'shop_pass_123' }),
            })
          ).json();
          shopToken = shopLogin.token;

          const adminOffRes = await fetch(`${url1}/api/admin/accounts/${encodeURIComponent(shopAccId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${headToken}` },
            body: JSON.stringify({
              mobileFeatures: { ...createdShop.account.mobileFeatures, invoice_download: false },
            }),
          });
          assert.strictEqual(adminOffRes.status, 200);
          assert.strictEqual((await adminOffRes.json()).account.mobileFeatures.invoice_download, false);
        } finally {
          await srv1.stop();
        }

        // 15b. Restart fresh store + server from same dataDir -> OFF state MUST persist!
        const store2 = createAccessAndLogStore({ dataDir: persistDir });
        const srv2 = createPrintServer({
          uploadDir: persistDir,
          port: 0,
          accessStore: store2,
          getAppConfig: () => ({ setupCompleted: true, jwtSecret: 'persist-test-jwt-secret' }),
        });
        const started2 = await srv2.start();
        const url2 = `http://127.0.0.1:${started2.port}`;
        try {
          const headLogin2 = await (
            await fetch(`${url2}/api/auth/login`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username: SUPER_HEAD_ADMIN_EMAIL, password: '@Rajan2005' }),
            })
          ).json();
          assert.strictEqual(headLogin2.account.mobileFeatures.invoice_download, false, 'Head Admin invoice_download OFF must survive restart');
          assert.strictEqual(headLogin2.account.mobileFeatures.smart_doc_enhancer, false);

          const shopProf2 = await (
            await fetch(`${url2}/api/profile`, { headers: { Authorization: `Bearer ${shopToken}` } })
          ).json();
          assert.strictEqual(shopProf2.account.mobileFeatures.invoice_download, false, 'Shop invoice_download OFF via Admin must survive restart');

          const shopSes2 = await (
            await fetch(`${url2}/api/session?token=${encodeURIComponent(shopQrToken)}`)
          ).json();
          assert.strictEqual(shopSes2.mobileFeatures.invoice_download, false);

          // Now toggle BOTH back ON -> restart -> verify ON persists!
          await fetch(`${url2}/api/profile`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${headLogin2.token}` },
            body: JSON.stringify({
              mobileFeatures: { ...headLogin2.account.mobileFeatures, invoice_download: true },
            }),
          });
          await fetch(`${url2}/api/admin/accounts/${encodeURIComponent(shopAccId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${headLogin2.token}` },
            body: JSON.stringify({
              mobileFeatures: { ...shopProf2.account.mobileFeatures, invoice_download: true },
            }),
          });
        } finally {
          await srv2.stop();
        }

        const store3 = createAccessAndLogStore({ dataDir: persistDir });
        const srv3 = createPrintServer({
          uploadDir: persistDir,
          port: 0,
          accessStore: store3,
          getAppConfig: () => ({ setupCompleted: true, jwtSecret: 'persist-test-jwt-secret' }),
        });
        const started3 = await srv3.start();
        const url3 = `http://127.0.0.1:${started3.port}`;
        try {
          const headLogin3 = await (
            await fetch(`${url3}/api/auth/login`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username: SUPER_HEAD_ADMIN_EMAIL, password: '@Rajan2005' }),
            })
          ).json();
          assert.strictEqual(headLogin3.account.mobileFeatures.invoice_download, true, 'Head Admin invoice_download ON must survive restart');

          const shopSes3 = await (
            await fetch(`${url3}/api/session?token=${encodeURIComponent(shopQrToken)}`)
          ).json();
          assert.strictEqual(shopSes3.mobileFeatures.invoice_download, true, 'Shop invoice_download ON must survive restart');
        } finally {
          await srv3.stop();
        }

        // 15c. Supabase pullAccountsFromSupabase must NOT overwrite newer local toggles with stale remote rows,
        //      and must handle super-head-admin-root non-UUID + empty {} mobile_features fallback cleanly.
        const http = require('http');
        const supaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-supa-mf-'));
        let failAccountWrites = false;
        const staleTime = new Date(Date.now() - 60000).toISOString();
        const remoteAccRows = new Map([
          [
            SUPER_HEAD_ADMIN_EMAIL,
            {
              id: '11111111-1111-4111-8111-111111111111',
              username: SUPER_HEAD_ADMIN_EMAIL,
              role: 'head_admin',
              shop_name: 'StudyKart HQ',
              status: 'active',
              valid_until: '2099-12-31T23:59:59.000Z',
              mobile_features: { invoice_download: true, id_card_a4: true },
              updated_at: staleTime,
            },
          ],
        ]);
        let remoteMetaPayload = {};
        let remoteMetaUpdatedAt = staleTime;
        const mockSupa2 = http.createServer((req, res) => {
          let body = '';
          req.on('data', (c) => (body += c));
          req.on('end', () => {
            res.setHeader('Content-Type', 'application/json');
            if (req.url.startsWith('/rest/v1/accounts')) {
              if (req.method === 'POST' || req.method === 'PATCH') {
                if (failAccountWrites) {
                  res.statusCode = 503;
                  return res.end(JSON.stringify({ error: 'Offline' }));
                }
                const parsed = JSON.parse(body || '{}');
                // Reject non-UUID id like Postgres does!
                if (parsed.id && !/^[0-9a-f-]{36}$/i.test(parsed.id)) {
                  res.statusCode = 400;
                  return res.end(JSON.stringify({ code: '22P02', message: `invalid input syntax for type uuid: "${parsed.id}"` }));
                }
                const qId = new URL('http://x' + req.url).searchParams.get('id')?.replace(/^eq\./, '');
                if (qId && !/^[0-9a-f-]{36}$/i.test(qId)) {
                  res.statusCode = 400;
                  return res.end(JSON.stringify({ code: '22P02', message: `invalid input syntax for type uuid: "${qId}"` }));
                }
                const qUser = new URL('http://x' + req.url).searchParams.get('username')?.replace(/^eq\./, '');
                const targetKey = parsed.username || qUser || Array.from(remoteAccRows.values()).find((r) => r.id === qId)?.username;
                if (!targetKey || !remoteAccRows.has(targetKey)) {
                  return res.end('[]');
                }
                const next = { ...remoteAccRows.get(targetKey), ...parsed };
                remoteAccRows.set(targetKey, next);
                return res.end(JSON.stringify([next]));
              }
              return res.end(JSON.stringify(Array.from(remoteAccRows.values())));
            }
            if (req.url.startsWith('/rest/v1/global_config')) {
              if (req.method === 'POST' || req.method === 'PATCH') {
                if (failAccountWrites) {
                  res.statusCode = 503;
                  return res.end(JSON.stringify({ error: 'Offline' }));
                }
                const parsed = JSON.parse(body || '{}');
                if (parsed.id === 'account_meta' && parsed.payload) {
                  remoteMetaPayload = parsed.payload;
                  remoteMetaUpdatedAt = parsed.updated_at || new Date().toISOString();
                }
                return res.end(JSON.stringify([parsed]));
              }
              return res.end(JSON.stringify([{ id: 'account_meta', payload: remoteMetaPayload, updated_at: remoteMetaUpdatedAt }]));
            }
            res.end('[]');
          });
        });
        await new Promise((r) => mockSupa2.listen(0, '127.0.0.1', r));
        try {
          const supaUrl2 = `http://127.0.0.1:${mockSupa2.address().port}`;
          const supaStore = createAccessAndLogStore({
            dataDir: supaDir,
            getSupabaseConfig: () => ({ supabaseUrl: supaUrl2, supabaseServiceKey: 'srv-key' }),
          });

          // Simulate offline toggle OFF -> local pendingSupabaseSync must NOT be clobbered when pull runs later
          failAccountWrites = true;
          const offRes = await supaStore.updateAccount('super-head-admin-root', {
            mobileFeatures: { invoice_download: false },
          });
          assert.strictEqual(offRes.account.mobileFeatures.invoice_download, false);

          // Reconnect & pull stale remote row -> local OFF must survive and sync forward!
          failAccountWrites = false;
          await supaStore.pullAccountsFromSupabase();
          const afterPull = supaStore.getAccountById('super-head-admin-root');
          assert.strictEqual(afterPull.mobileFeatures.invoice_download, false, 'Stale Supabase row must NOT revert local invoice_download OFF');

          // Also verify empty {} mobile_features in Supabase falls back to account_meta instead of resetting to defaults
          await new Promise((r) => setTimeout(r, 30));
          const remoteRow = remoteAccRows.get(SUPER_HEAD_ADMIN_EMAIL);
          remoteRow.mobile_features = {};
          remoteRow.updated_at = staleTime;
          remoteMetaPayload[SUPER_HEAD_ADMIN_EMAIL] = {
            mobileFeatures: { invoice_download: false, id_card_a4: false },
            updatedAt: new Date(Date.now() + 5000).toISOString(),
          };
          remoteMetaUpdatedAt = new Date(Date.now() + 5000).toISOString();
          const supaDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-supa-mf-b-'));
          const supaStoreB = createAccessAndLogStore({
            dataDir: supaDirB,
            getSupabaseConfig: () => ({ supabaseUrl: supaUrl2, supabaseServiceKey: 'srv-key' }),
          });
          await supaStoreB.pullAccountsFromSupabase();
          const pulledB = supaStoreB.getAccountById('super-head-admin-root');
          assert.strictEqual(pulledB.mobileFeatures.invoice_download, false, 'Empty {} row.mobile_features must fall back to account_meta');
          assert.strictEqual(pulledB.mobileFeatures.id_card_a4, false);
          fs.rmSync(supaDirB, { recursive: true, force: true });
        } finally {
          mockSupa2.close();
          fs.rmSync(supaDir, { recursive: true, force: true });
        }
      } finally {
        fs.rmSync(persistDir, { recursive: true, force: true });
      }
    }

    // 16. Preserve existing Razorpay Key Secret when saving Profile with blank secret field
    {
      const saveSecretRes = await fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { ...adminAuthHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentMode: 'razorpay',
          razorpayKeyId: 'rzp_test_keepsecret',
          razorpayKeySecret: 'super_secret_value_123',
        }),
      });
      assert.strictEqual(saveSecretRes.status, 200);
      const saveSecretBody = await saveSecretRes.json();
      assert.strictEqual(saveSecretBody.config.hasRazorpaySecret, true);

      const blankResaveRes = await fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { ...adminAuthHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paymentMode: 'razorpay',
          razorpayKeyId: 'rzp_test_keepsecret',
          razorpayKeySecret: '',
        }),
      });
      assert.strictEqual(blankResaveRes.status, 200);
      const blankResaveBody = await blankResaveRes.json();
      assert.strictEqual(
        blankResaveBody.config.hasRazorpaySecret,
        true,
        'Empty razorpayKeySecret must never wipe an already-saved secret'
      );
    }

    // 17. Persistent login token (no auto-expiry) & survives server restart via persisted jwtSecret
    {
      const restartTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-jwt-restart-'));
      let savedCfg = { setupCompleted: true, autoDelete: true };
      const srvA = createPrintServer({
        uploadDir: path.join(restartTemp, 'uploads'),
        port: 0,
        getAppConfig: () => savedCfg,
        updateAppConfig: (u) => {
          savedCfg = { ...savedCfg, ...u };
          return savedCfg;
        },
        accessStore,
      });
      const startedA = await srvA.start();
      let persistentTok = '';
      try {
        const lRes = await fetch(`http://127.0.0.1:${startedA.port}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username: SUPER_HEAD_ADMIN_EMAIL, password: '@Rajan2005' }),
        });
        assert.strictEqual(lRes.status, 200);
        const lBody = await lRes.json();
        persistentTok = lBody.token;
        const claims = JSON.parse(Buffer.from(persistentTok.split('.')[1], 'base64url').toString('utf8'));
        assert.strictEqual(claims.exp, undefined, 'Interactive session JWT must not auto-expire');
        assert.ok(savedCfg.jwtSecret && savedCfg.jwtSecret.length >= 32, 'jwtSecret must be persisted across restarts');
      } finally {
        await srvA.stop();
      }

      const srvB = createPrintServer({
        uploadDir: path.join(restartTemp, 'uploads'),
        port: 0,
        getAppConfig: () => savedCfg,
        updateAppConfig: (u) => {
          savedCfg = { ...savedCfg, ...u };
          return savedCfg;
        },
        accessStore,
      });
      const startedB = await srvB.start();
      try {
        const profAfterRestart = await fetch(`http://127.0.0.1:${startedB.port}/api/profile`, {
          headers: { Authorization: `Bearer ${persistentTok}` },
        });
        assert.strictEqual(profAfterRestart.status, 200, 'Saved token must keep user logged in after restart');
      } finally {
        await srvB.stop();
        fs.rmSync(restartTemp, { recursive: true, force: true });
      }
    }

    // 18. Real-time Head Admin sync: same-server SSE + cross-instance Supabase propagation
    {
      const http = require('http');
      const rtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-rt-same-'));
      try {
        const rtStore = createAccessAndLogStore({ dataDir: rtDir });
        const rtSrv = createPrintServer({
          uploadDir: path.join(rtDir, 'uploads'),
          port: 0,
          accessStore: rtStore,
          getAppConfig: () => ({ setupCompleted: true, jwtSecret: 'rt-same-jwt-secret' }),
        });
        const { port: rtPort } = await rtSrv.start();
        const rtUrl = `http://127.0.0.1:${rtPort}`;
        try {
          const hLogin = await (
            await fetch(`${rtUrl}/api/auth/login`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username: SUPER_HEAD_ADMIN_EMAIL, password: '@Rajan2005' }),
            })
          ).json();
          const hToken = hLogin.token;

          const created = await (
            await fetch(`${rtUrl}/api/admin/accounts`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hToken}` },
              body: JSON.stringify({
                username: 'rt_shop@studykart.com',
                password: 'rt_password_123',
                shopName: 'RT Initial Shop',
              }),
            })
          ).json();
          const shopId = created.account.id;
          const oldQr = created.account.shopQrToken;

          const sLogin = await (
            await fetch(`${rtUrl}/api/auth/login`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username: 'rt_shop@studykart.com', password: 'rt_password_123' }),
            })
          ).json();
          const sToken = sLogin.token;

          const sseCtrl = new AbortController();
          const receivedEvents = [];
          const sseRes = await fetch(`${rtUrl}/api/events?authToken=${encodeURIComponent(sToken)}`, {
            signal: sseCtrl.signal,
          });
          const sseReader = sseRes.body.getReader();
          const readSse = (async () => {
            const dec = new TextDecoder();
            let buf = '';
            while (true) {
              const { value, done } = await sseReader.read().catch(() => ({ done: true }));
              if (done) break;
              buf += dec.decode(value, { stream: true });
              const chunks = buf.split('\n\n');
              buf = chunks.pop() || '';
              for (const chunk of chunks) {
                const evLine = chunk.split('\n').find((l) => l.startsWith('event: '));
                const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
                if (evLine && dataLine) {
                  receivedEvents.push({ event: evLine.slice(7).trim(), data: JSON.parse(dataLine.slice(6)) });
                }
              }
            }
          })();

          // Update shopName, qrTagline, rateBw, mobileFeatures via PATCH /api/admin/accounts/:id
          const updRes = await fetch(`${rtUrl}/api/admin/accounts/${encodeURIComponent(shopId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hToken}` },
            body: JSON.stringify({
              shopName: 'RT Renamed Shop',
              qrTagline: 'Instant Print Live Tagline',
              rateBw: 4,
              mobileFeatures: { id_card_a4: false, invoice_download: false },
            }),
          });
          assert.strictEqual(updRes.status, 200);

          // Rotate QR via POST /api/admin/accounts/:id/rotate-qr
          const rotRes = await fetch(`${rtUrl}/api/admin/accounts/${encodeURIComponent(shopId)}/rotate-qr`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${hToken}` },
          });
          assert.strictEqual(rotRes.status, 200);
          const rotData = await rotRes.json();
          assert.ok(rotData.token && rotData.token !== oldQr, 'rotate-qr must generate a new QR token');
          assert.strictEqual((await fetch(`${rtUrl}/api/session?token=${encodeURIComponent(oldQr)}`)).status, 403);
          assert.strictEqual((await fetch(`${rtUrl}/api/session?token=${encodeURIComponent(rotData.token)}`)).status, 200);

          // Suspend via PATCH /api/admin/accounts/:id/status -> immediate 403 on /api/profile & /api/auth/login with exact suspended message
          const suspRes = await fetch(`${rtUrl}/api/admin/accounts/${encodeURIComponent(shopId)}/status`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hToken}` },
            body: JSON.stringify({ status: 'suspended' }),
          });
          assert.strictEqual(suspRes.status, 200);
          const profBlocked = await fetch(`${rtUrl}/api/profile`, { headers: { Authorization: `Bearer ${sToken}` } });
          assert.strictEqual(profBlocked.status, 403, 'Suspended user must immediately get 403 on /api/profile');
          const profBlockedBody = await profBlocked.json();
          assert.strictEqual(profBlockedBody.blocked, true);
          assert.strictEqual(profBlockedBody.error, 'Your account has been suspended. Please contact admin.');

          const loginBlocked = await fetch(`${rtUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'rt_shop@studykart.com', password: 'rt_password_123' }),
          });
          assert.strictEqual(loginBlocked.status, 403);
          const loginBlockedBody = await loginBlocked.json();
          assert.strictEqual(loginBlockedBody.blocked, true);
          assert.strictEqual(loginBlockedBody.error, 'Your account has been suspended. Please contact admin.');

          // Even an SSE connection opened WHILE suspended must still receive reactivation account_updated
          const suspSseCtrl = new AbortController();
          const suspSseEvents = [];
          const suspSseRes = await fetch(`${rtUrl}/api/events?authToken=${encodeURIComponent(sToken)}`, {
            signal: suspSseCtrl.signal,
          });
          const suspSseReader = suspSseRes.body.getReader();
          const readSuspSse = (async () => {
            const dec = new TextDecoder();
            let buf = '';
            while (true) {
              const { value, done } = await suspSseReader.read().catch(() => ({ done: true }));
              if (done) break;
              buf += dec.decode(value, { stream: true });
              const chunks = buf.split('\n\n');
              buf = chunks.pop() || '';
              for (const chunk of chunks) {
                const evLine = chunk.split('\n').find((l) => l.startsWith('event: '));
                const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
                if (evLine && dataLine) {
                  suspSseEvents.push({ event: evLine.slice(7).trim(), data: JSON.parse(dataLine.slice(6)) });
                }
              }
            }
          })();

          // Reactivate -> /api/profile returns 200 again & suspended SSE receives active account_updated
          const reactRes = await fetch(`${rtUrl}/api/admin/accounts/${encodeURIComponent(shopId)}/status`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hToken}` },
            body: JSON.stringify({ status: 'active' }),
          });
          assert.strictEqual(reactRes.status, 200);
          assert.strictEqual(
            (await fetch(`${rtUrl}/api/profile`, { headers: { Authorization: `Bearer ${sToken}` } })).status,
            200
          );

          await new Promise((r) => setTimeout(r, 50));
          suspSseCtrl.abort();
          await readSuspSse.catch(() => {});
          assert.ok(
            suspSseEvents.some((e) => e.event === 'account_updated' && e.data.account?.status === 'active'),
            'Suspended SSE stream must receive account_updated reactivation event'
          );

          await new Promise((r) => setTimeout(r, 50));
          sseCtrl.abort();
          await readSse.catch(() => {});

          assert.ok(receivedEvents.some((e) => e.event === 'account_updated' && e.data.account?.shopName === 'RT Renamed Shop'));
          assert.ok(receivedEvents.some((e) => e.event === 'mobile_features_updated' && e.data.mobileFeatures?.id_card_a4 === false));
          assert.ok(receivedEvents.some((e) => e.event === 'config_updated' && e.data.qrTagline === 'Instant Print Live Tagline'));
          assert.ok(receivedEvents.some((e) => e.event === 'qr_token_rotated' && e.data.token === rotData.token));
          assert.ok(receivedEvents.some((e) => e.event === 'account_updated' && e.data.account?.status === 'suspended'));

          // Verify undismissable #accountSuspendedLockModal HTML & client lock logic exist
          const deskHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
          assert.ok(deskHtml.includes('id="accountSuspendedLockModal"'));
          assert.ok(deskHtml.includes('z-index:9999'));
          assert.ok(deskHtml.includes('Your account has been suspended. Please contact admin.'));
          const deskJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
          assert.ok(deskJs.includes('showAccountSuspendedLock'));
          assert.ok(deskJs.includes('hideAccountSuspendedLock'));
          assert.ok(deskJs.includes('setWorkspaceInert'));
        } finally {
          await rtSrv.stop();
        }
      } finally {
        fs.rmSync(rtDir, { recursive: true, force: true });
      }
    }

    // 19. Cross-instance sync across two servers sharing Supabase (mockSupa)
    {
      const http = require('http');
      const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-cross-a-'));
      const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-cross-b-'));
      const supaRows = new Map();
      let metaPayload = {};
      let metaUpdatedAt = new Date().toISOString();

      const mockSupa = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.setHeader('Content-Type', 'application/json');
          const urlObj = new URL('http://x' + req.url);
          if (req.url.startsWith('/rest/v1/accounts')) {
            const qId = urlObj.searchParams.get('id')?.replace(/^eq\./, '');
            const qUser = urlObj.searchParams.get('username')?.replace(/^eq\./, '');
            if (req.method === 'DELETE') {
              let targetKey = qUser;
              if (!targetKey && qId) {
                targetKey = Array.from(supaRows.values()).find((r) => r.id === qId)?.username;
              }
              if (targetKey) supaRows.delete(targetKey);
              return res.end(JSON.stringify([]));
            }
            if (req.method === 'POST' || req.method === 'PATCH') {
              const parsed = JSON.parse(body || '{}');
              const targetKey = parsed.username || qUser || Array.from(supaRows.values()).find((r) => r.id === qId)?.username;
              if (!targetKey) return res.end('[]');
              const existing = supaRows.get(targetKey) || {};
              if (req.method === 'PATCH' && !supaRows.has(targetKey)) {
                return res.end('[]');
              }
              const merged = { ...existing, ...parsed };
              supaRows.set(targetKey, merged);
              return res.end(JSON.stringify([merged]));
            }
            let list = Array.from(supaRows.values());
            if (qUser) list = list.filter((r) => r.username === qUser);
            if (qId) list = list.filter((r) => r.id === qId);
            return res.end(JSON.stringify(list));
          }
          if (req.url.startsWith('/rest/v1/global_config')) {
            if (req.method === 'POST' || req.method === 'PATCH') {
              const parsed = JSON.parse(body || '{}');
              if (parsed.id === 'account_meta' && parsed.payload) {
                metaPayload = parsed.payload;
                metaUpdatedAt = parsed.updated_at || new Date().toISOString();
              }
              return res.end(JSON.stringify([parsed]));
            }
            return res.end(JSON.stringify([{ id: 'account_meta', payload: metaPayload, updated_at: metaUpdatedAt }]));
          }
          res.end('[]');
        });
      });

      await new Promise((r) => mockSupa.listen(0, '127.0.0.1', r));
      const mockSupaUrl = `http://127.0.0.1:${mockSupa.address().port}`;
      const sharedCfg = {
        setupCompleted: true,
        jwtSecret: 'cross-instance-shared-jwt-secret-32',
        supabaseUrl: mockSupaUrl,
        supabaseServiceKey: 'test-srv-key',
      };

      const storeA = createAccessAndLogStore({
        dataDir: dirA,
        getSupabaseConfig: () => ({ supabaseUrl: mockSupaUrl, supabaseServiceKey: 'test-srv-key' }),
      });
      const storeB = createAccessAndLogStore({
        dataDir: dirB,
        getSupabaseConfig: () => ({ supabaseUrl: mockSupaUrl, supabaseServiceKey: 'test-srv-key' }),
      });
      await storeA.pushAllAccountsToSupabase();

      const srvA = createPrintServer({
        uploadDir: path.join(dirA, 'uploads'),
        port: 0,
        accessStore: storeA,
        getAppConfig: () => sharedCfg,
      });
      const srvB = createPrintServer({
        uploadDir: path.join(dirB, 'uploads'),
        port: 0,
        accessStore: storeB,
        getAppConfig: () => sharedCfg,
      });
      const startedA = await srvA.start();
      const startedB = await srvB.start();
      const urlA = `http://127.0.0.1:${startedA.port}`;
      const urlB = `http://127.0.0.1:${startedB.port}`;

      try {
        const headA = await (
          await fetch(`${urlA}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: SUPER_HEAD_ADMIN_EMAIL, password: '@Rajan2005' }),
          })
        ).json();

        // Head Admin on Laptop A creates shop user
        const created = await (
          await fetch(`${urlA}/api/admin/accounts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${headA.token}` },
            body: JSON.stringify({
              username: 'cross_shop@studykart.com',
              password: 'cross_password_123',
              shopName: 'Cross Shop A',
            }),
          })
        ).json();
        const crossId = created.account.id;
        const initialQr = created.account.shopQrToken;

        // Shop user signs in on Laptop B and opens SSE on Laptop B
        const loginB = await (
          await fetch(`${urlB}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: 'cross_shop@studykart.com', password: 'cross_password_123' }),
          })
        ).json();
        assert.ok(loginB.token, 'Shop user must be able to sign in on Laptop B');
        const tokenB = loginB.token;

        const sseCtrlB = new AbortController();
        const sseEventsB = [];
        const sseResB = await fetch(`${urlB}/api/events?authToken=${encodeURIComponent(tokenB)}`, {
          signal: sseCtrlB.signal,
        });
        const sseReaderB = sseResB.body.getReader();
        const readSseB = (async () => {
          const dec = new TextDecoder();
          let buf = '';
          while (true) {
            const { value, done } = await sseReaderB.read().catch(() => ({ done: true }));
            if (done) break;
            buf += dec.decode(value, { stream: true });
            const chunks = buf.split('\n\n');
            buf = chunks.pop() || '';
            for (const chunk of chunks) {
              const evLine = chunk.split('\n').find((l) => l.startsWith('event: '));
              const dataLine = chunk.split('\n').find((l) => l.startsWith('data: '));
              if (evLine && dataLine) {
                sseEventsB.push({ event: evLine.slice(7).trim(), data: JSON.parse(dataLine.slice(6)) });
              }
            }
          }
        })();

        // 19a. Mobile layout + shopName + qrTagline update on Laptop A propagates to Laptop B
        await fetch(`${urlA}/api/admin/accounts/${encodeURIComponent(crossId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${headA.token}` },
          body: JSON.stringify({
            shopName: 'Cross Shop Updated',
            qrTagline: 'Cross Tagline Synced',
            mobileFeatures: { id_card_a4: false, passport_photo: false },
          }),
        });
        const profB1 = await fetch(`${urlB}/api/profile`, { headers: { Authorization: `Bearer ${tokenB}` } });
        assert.strictEqual(profB1.status, 200);
        const profB1Data = await profB1.json();
        assert.strictEqual(profB1Data.account.shopName, 'Cross Shop Updated');
        assert.strictEqual(profB1Data.account.settings.qrTagline, 'Cross Tagline Synced');
        assert.strictEqual(profB1Data.account.mobileFeatures.id_card_a4, false);

        // 19b. QR rotation on Laptop A propagates to Laptop B (/api/session & SSE)
        const rotA = await (
          await fetch(`${urlA}/api/admin/accounts/${encodeURIComponent(crossId)}/rotate-qr`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${headA.token}` },
          })
        ).json();
        assert.ok(rotA.token && rotA.token !== initialQr);

        const sesB = await fetch(`${urlB}/api/session`, { headers: { Authorization: `Bearer ${tokenB}` } });
        assert.strictEqual(sesB.status, 200);
        const sesBData = await sesB.json();
        assert.strictEqual(sesBData.token, rotA.token, 'Laptop B /api/session must return rotated QR token');
        assert.strictEqual(sesBData.config.qrTagline, 'Cross Tagline Synced');
        assert.strictEqual((await fetch(`${urlB}/api/session?token=${encodeURIComponent(initialQr)}`)).status, 403);
        assert.strictEqual((await fetch(`${urlB}/api/session?token=${encodeURIComponent(rotA.token)}`)).status, 200);

        // 19c. Block / Suspend on Laptop A immediately enforces 403 on Laptop B
        await fetch(`${urlA}/api/admin/accounts/${encodeURIComponent(crossId)}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${headA.token}` },
          body: JSON.stringify({ status: 'blocked' }),
        });
        const blockedProfB = await fetch(`${urlB}/api/profile`, { headers: { Authorization: `Bearer ${tokenB}` } });
        assert.strictEqual(blockedProfB.status, 403, 'Blocked user on Laptop A must get 403 on Laptop B');

        // Reactivate on Laptop A -> Laptop B immediately allows access again
        await fetch(`${urlA}/api/admin/accounts/${encodeURIComponent(crossId)}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${headA.token}` },
          body: JSON.stringify({ status: 'active' }),
        });
        const activeProfB = await fetch(`${urlB}/api/profile`, { headers: { Authorization: `Bearer ${tokenB}` } });
        assert.strictEqual(activeProfB.status, 200);

        // 19d. Delete on Laptop A propagates to Laptop B (401 + account_deleted SSE)
        await fetch(`${urlA}/api/admin/accounts/${encodeURIComponent(crossId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${headA.token}` },
        });
        const deletedProfB = await fetch(`${urlB}/api/profile`, { headers: { Authorization: `Bearer ${tokenB}` } });
        assert.strictEqual(deletedProfB.status, 401, 'Deleted user on Laptop A must get 401 on Laptop B');

        await new Promise((r) => setTimeout(r, 50));
        sseCtrlB.abort();
        await readSseB.catch(() => {});

        assert.ok(sseEventsB.some((e) => e.event === 'mobile_features_updated' && e.data.mobileFeatures?.id_card_a4 === false));
        assert.ok(sseEventsB.some((e) => e.event === 'qr_token_rotated' && e.data.token === rotA.token));
        assert.ok(sseEventsB.some((e) => e.event === 'account_updated' && e.data.account?.status === 'blocked'));
        assert.ok(sseEventsB.some((e) => e.event === 'account_deleted' && e.data.accountId === crossId));
      } finally {
        await srvA.stop();
        await srvB.stop();
        mockSupa.close();
        fs.rmSync(dirA, { recursive: true, force: true });
        fs.rmSync(dirB, { recursive: true, force: true });
      }
    }

    // 20. Cross-Device Support Ticket Sync, Unique Ticket IDs & Head-Admin-Only Close/Reopen
    {
      const supDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-sup-a-'));
      const supDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-sup-b-'));
      let remoteSupportState = null;
      const mockSupaSup = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          res.setHeader('Content-Type', 'application/json');
          if (req.url.startsWith('/rest/v1/global_config')) {
            if (req.method === 'POST' || req.method === 'PATCH') {
              const parsed = JSON.parse(body || '{}');
              if (parsed.id === 'support_state' && parsed.payload) {
                remoteSupportState = parsed.payload;
              }
              return res.end(JSON.stringify([parsed]));
            }
            if (req.url.includes('id=eq.support_state') && remoteSupportState) {
              return res.end(JSON.stringify([{ id: 'support_state', payload: remoteSupportState }]));
            }
            return res.end('[]');
          }
          res.end('[]');
        });
      });
      await new Promise((r) => mockSupaSup.listen(0, '127.0.0.1', r));
      try {
        const supUrl = `http://127.0.0.1:${mockSupaSup.address().port}`;
        const storeA = createAccessAndLogStore({
          dataDir: supDirA,
          getSupabaseConfig: () => ({ supabaseUrl: supUrl, supabaseServiceKey: 'srv-key' }),
        });
        const storeB = createAccessAndLogStore({
          dataDir: supDirB,
          getSupabaseConfig: () => ({ supabaseUrl: supUrl, supabaseServiceKey: 'srv-key' }),
        });

        const t1 = await storeA.createSupportTicket({
          userId: 'user-a',
          shopName: 'Shop A',
          username: 'shopa',
          subject: 'Printer jam',
          message: 'Help needed',
        });
        const t2 = await storeB.createSupportTicket({
          userId: 'user-b',
          shopName: 'Shop B',
          username: 'shopb',
          subject: 'Second device issue',
          message: 'Raised on device B',
        });
        assert.notStrictEqual(t1.ticket.conversationNo, t2.ticket.conversationNo, 'Ticket IDs across devices must never collide');

        const pullA = await storeA.pullSupportTicketsFromSupabase();
        assert.strictEqual(pullA.ok, true);
        const inboxA = storeA.listSupportTickets({ userId: 'super-head-admin-root', role: 'head_admin' });
        assert.ok(inboxA.some((t) => t.id === t2.ticket.id), 'Head Admin inbox must receive device B ticket');

        // Shop user cannot close or reopen closed ticket
        const userCloseDenied = await storeB.updateSupportTicketStatus({
          ticketId: t2.ticket.id,
          nextStatus: 'closed',
          actorId: 'user-b',
          actorRole: 'standard_user',
        });
        assert.strictEqual(userCloseDenied.statusCode, 403);

        // Head Admin closes ticket -> user cannot message or reopen -> Head Admin can read & reopen
        const closedRes = await storeA.updateSupportTicketStatus({
          ticketId: t2.ticket.id,
          nextStatus: 'closed',
          actorId: 'super-head-admin-root',
          actorRole: 'head_admin',
        });
        assert.strictEqual(closedRes.ticket.status, 'closed');

        const msgOnClosed = await storeA.addSupportMessage({
          ticketId: t2.ticket.id,
          senderId: 'user-b',
          senderRole: 'shop_user',
          message: 'Trying after close',
        });
        assert.strictEqual(msgOnClosed.statusCode, 403);

        const adminReadClosed = storeA.getSupportTicketDetail(t2.ticket.id, {
          userId: 'super-head-admin-root',
          role: 'head_admin',
        });
        assert.ok(adminReadClosed.messages.length >= 2, 'Head Admin must still read closed ticket chat');

        const reopenedRes = await storeA.updateSupportTicketStatus({
          ticketId: t2.ticket.id,
          nextStatus: 'reopened',
          actorId: 'super-head-admin-root',
          actorRole: 'head_admin',
        });
        assert.strictEqual(reopenedRes.ticket.status, 'reopened');
      } finally {
        mockSupaSup.close();
        fs.rmSync(supDirA, { recursive: true, force: true });
        fs.rmSync(supDirB, { recursive: true, force: true });
      }
    }

    // 21. Windows USB Printer Hardware Detection (Unplugged USB PnP -> Offline)
    {
      const { resolveWindowsPrinterStatus } = require('../config');
      const unplugged = resolveWindowsPrinterStatus(
        { Name: 'EPSON L3250 Series (Copy 3)', PortName: 'USB001', PrinterStatus: 0, WorkOffline: null },
        [{ FriendlyName: 'EPSON L3250 Series', Status: 'Unknown', Present: false, InstanceId: 'USBPRINT\\EPSONL3250_SERIES\\7&38C86240&0&USB001' }]
      );
      assert.strictEqual(unplugged.online, false);
      assert.strictEqual(unplugged.hardwareStatus, 'Offline');

      const plugged = resolveWindowsPrinterStatus(
        { Name: 'EPSON L3250 Series (Copy 3)', PortName: 'USB001', PrinterStatus: 0, WorkOffline: null },
        [{ FriendlyName: 'EPSON L3250 Series', Status: 'OK', Present: true, InstanceId: 'USBPRINT\\EPSONL3250_SERIES\\7&38C86240&0&USB001' }]
      );
      assert.strictEqual(plugged.online, true);
      assert.strictEqual(plugged.hardwareStatus, 'Online');

      const paperErr = resolveWindowsPrinterStatus(
        { Name: 'HP LaserJet', PortName: 'IP_192.168.1.50', PrinterStatus: 5, WorkOffline: false },
        []
      );
      assert.strictEqual(paperErr.online, false);
      assert.strictEqual(paperErr.hardwareStatus, 'Paper Out');
    }

    // 22. Large File Upload Support (> 50 MB up to 500 MB Limit)
    {
      const bigFilePath = path.join(tempDir, 'large-60mb.pdf');
      const pdfPrefix = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
      const fh = fs.openSync(bigFilePath, 'w');
      try {
        fs.writeSync(fh, pdfPrefix, 0, pdfPrefix.length, 0);
        // Write sparse 60 MB PDF (strictly > old 50 MB cap, well inside 500 MB cap)
        fs.writeSync(fh, Buffer.from('\n%PAD\n'), 0, 6, 60 * 1024 * 1024);
      } finally {
        fs.closeSync(fh);
      }
      const sessBody = await (await fetch(`${baseUrl}/api/session`, { headers: adminAuthHeaders })).json();
      const bigFd = new FormData();
      bigFd.append('file', new Blob([fs.readFileSync(bigFilePath)], { type: 'application/pdf' }), 'big-notes-60mb.pdf');
      bigFd.append('colorMode', 'bw');
      bigFd.append('copies', '1');
      bigFd.append('paperSize', 'A4');
      const bigUpRes = await fetch(`${baseUrl}/api/upload/${sessBody.token}`, { method: 'POST', body: bigFd });
      assert.strictEqual(bigUpRes.status, 201, '60 MB PDF upload must succeed under 500 MB limit');
      const bigUpBody = await bigUpRes.json();
      assert.ok(bigUpBody.job?.sizeBytes > 55 * 1024 * 1024);
    }

    // 23. Centralized Multi-Tenant API Gateway, Tenant Auth, Signed Webhook & SSE Print Dispatch
    {
      const cryptoMod = require('crypto');
      const { createGatewayRouter } = require('../gateway-proxy');
      const gwSecret = 'rzp_wh_test_secret_987';
      const gwTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-gw-test-'));
      let lastWebhookTrigger = null;
      const gwApp = require('express')();
      const gw = createGatewayRouter({
        accessStore,
        getAppConfig: () => ({ razorpayWebhookSecret: gwSecret }),
        onWebhookPrintTrigger: (t) => {
          lastWebhookTrigger = t;
        },
      });
      gwApp.use('/api/gateway', gw.router);
      const gwSrv = await new Promise((resolve) => {
        const s = gwApp.listen(0, '127.0.0.1', () => resolve(s));
      });
      const gwBase = `http://127.0.0.1:${gwSrv.address().port}`;
      try {
        // Unauthenticated tenant blocked
        const noAuthRes = await fetch(`${gwBase}/api/gateway/razorpay/orders`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ amountPaise: 500 }),
        });
        assert.strictEqual(noAuthRes.status, 401);

        // Wrong tenant token blocked
        const headAcc = accessStore.listAccounts().find((a) => a.role === 'head_admin');
        const badTokRes = await fetch(`${gwBase}/api/gateway/razorpay/orders`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-tenant-id': headAcc.id,
            Authorization: 'Bearer wrong_token_xyz',
          },
          body: JSON.stringify({ amountPaise: 500 }),
        });
        assert.strictEqual(badTokRes.status, 401);

        // Connect tenant SSE stream & dispatch signed Razorpay webhook
        const ac = new AbortController();
        const sseRes = await fetch(
          `${gwBase}/api/gateway/stream?tenant_id=${encodeURIComponent(headAcc.id)}&token=${encodeURIComponent(headAcc.shopQrToken)}`,
          { signal: ac.signal }
        );
        assert.strictEqual(sseRes.status, 200);
        const reader = sseRes.body.getReader();
        const dec = new TextDecoder();
        let sseBuf = '';
        // Read initial gateway_connected event
        while (!sseBuf.includes('gateway_connected')) {
          const { value } = await reader.read();
          sseBuf += dec.decode(value, { stream: true });
        }

        // Register order -> tenant mapping and send invalid webhook signature first
        gw.registerOrderTenant('order_gw_123', headAcc.id, 'job_gw_123');
        const whPayload = JSON.stringify({
          event: 'payment.captured',
          payload: {
            payment: {
              entity: {
                id: 'pay_gw_123',
                order_id: 'order_gw_123',
                amount: 1200,
                status: 'captured',
                notes: { tenant_id: headAcc.id, jobId: 'job_gw_123' },
              },
            },
          },
        });
        const badSigRes = await fetch(`${gwBase}/api/gateway/razorpay/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': 'bad_sig' },
          body: whPayload,
        });
        assert.strictEqual(badSigRes.status, 401);

        const validSig = cryptoMod.createHmac('sha256', gwSecret).update(whPayload).digest('hex');
        const goodWhRes = await fetch(`${gwBase}/api/gateway/razorpay/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': validSig },
          body: whPayload,
        });
        assert.strictEqual(goodWhRes.status, 200);
        const goodWhBody = await goodWhRes.json();
        assert.strictEqual(goodWhBody.ok, true);
        assert.strictEqual(goodWhBody.tenantId, headAcc.id);
        assert.strictEqual(goodWhBody.delivered, 1);
        assert.strictEqual(lastWebhookTrigger?.paymentId, 'pay_gw_123');

        while (!sseBuf.includes('gateway_print_trigger')) {
          const { value } = await reader.read();
          sseBuf += dec.decode(value, { stream: true });
        }
        assert.ok(sseBuf.includes('pay_gw_123'));
        ac.abort();
      } finally {
        gwSrv.close();
        fs.rmSync(gwTemp, { recursive: true, force: true });
      }
    }

    console.log('All StudyKart Print QR tests passed!');
  } finally {
    await server.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
