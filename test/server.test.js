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

    for (const asset of ['/assets/pdf-lib.min.js', '/assets/pdfjs/pdf.min.mjs', '/assets/pdfjs/pdf.worker.min.mjs']) {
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
    assert.ok(!homeHtml.includes('rabbit182005@gmail.com'));
    assert.ok(!/[\u0900-\u097F]/.test(homeHtml), 'Zero Hindi/Devanagari characters allowed in desktop HTML');
    const mobUiHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'upload.html'), 'utf8');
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
        brandName: 'StudyKart',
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
    assert.strictEqual(account.brandName, 'StudyKart');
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
    assert.strictEqual(userSess1.shop.brandName, 'StudyKart');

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
    assert.ok(indexHtmlSrc.includes('id="deskQuickDropzone"') && indexHtmlSrc.includes('class="support-composer-bar"'), 'Support composer and desktop dropzone UI must exist');
    assert.ok(stylesCssSrc.includes('.desk-dropzone') && stylesCssSrc.includes('.support-pane-card'), 'Polished Support and Dropzone CSS styles must exist');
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
    assert.ok(appJsSrc.includes('if (!state.authToken && window.electronAPI?.getConfig)'), '6s loadPrinters poll must NOT overwrite authenticated user config');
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
    assert.ok(pkgJson.author && pkgJson.build?.win?.publisherName === 'StudyKart', 'Windows PE metadata must define publisher and author');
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

    console.log('All Study Card Print tests passed!');
  } finally {
    await server.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
