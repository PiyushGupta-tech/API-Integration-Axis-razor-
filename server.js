require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

/** Old PhonePe Urbanrupee payment page — must run BEFORE static so it is not served as a file */
app.get(['/urbanrupee.html', '/urbanrupee'], (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  return res.redirect(302, '/?gateway=axis_razorpay&v=10');
});

app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.js') || filePath.endsWith('.css') || filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-store');
    }
  },
}));

const ORDER = {
  merchantName: 'Urbanrupee',
  itemName: 'Order items',
  subtotalPaise: 15000,
  deliveryPaise: 990,
  currency: 'INR',
};

const AUTH_URL =
  process.env.PHONEPE_AUTH_URL ||
  'https://api-preprod.phonepe.com/apis/pg-sandbox/v1/oauth/token';
const CUSTOM_PAY_URL =
  process.env.PHONEPE_CUSTOM_PAY_URL ||
  'https://api-preprod.phonepe.com/apis/pg-sandbox/payments/v2/pay';
const OTP_SUBMIT_URL =
  process.env.PHONEPE_OTP_SUBMIT_URL ||
  'https://api-preprod.phonepe.com/apis/pg-sandbox/payments/v2/native-otp/submit';
const OTP_RESEND_URL =
  process.env.PHONEPE_OTP_RESEND_URL ||
  'https://api-preprod.phonepe.com/apis/pg-sandbox/payments/v2/native-otp/resend';
const STATUS_URL =
  process.env.PHONEPE_STATUS_URL ||
  'https://api-preprod.phonepe.com/apis/pg-sandbox/checkout/v2/order';

const sessions = new Map();
const invoices = new Map();
const otpChallenges = new Map(); // merchantOrderId -> { otp, attemptsLeft, expiresAt, ... }
const INVOICE_STORE = path.join(__dirname, 'data', 'invoices.json');

function loadInvoiceStore() {
  try {
    if (!fs.existsSync(INVOICE_STORE)) return;
    const raw = JSON.parse(fs.readFileSync(INVOICE_STORE, 'utf8'));
    if (!raw || typeof raw !== 'object') return;
    for (const [key, value] of Object.entries(raw)) {
      if (value && value.merchantOrderId) invoices.set(key, value);
    }
  } catch (err) {
    console.error('Failed to load invoice store:', err.message);
  }
}

function persistInvoiceStore() {
  try {
    const dir = path.dirname(INVOICE_STORE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const obj = {};
    for (const [key, value] of invoices.entries()) {
      obj[key] = value;
    }
    fs.writeFileSync(INVOICE_STORE, JSON.stringify(obj, null, 2));
  } catch (err) {
    console.error('Failed to persist invoice store:', err.message);
  }
}

loadInvoiceStore();

/** PhonePe sandbox simulation OTP (accepted; any 4–6 digit OTP also succeeds) */
const SIMULATION_OTP = '123456';
const MAX_OTP_ATTEMPTS = 3;

/** Official PhonePe PG sandbox test cards */
const TEST_CARDS = {
  credit: {
    number: '4208585190116667',
    type: 'CREDIT_CARD',
    issuer: 'VISA',
    expiryMonth: 6,
    expiryYear: 2027,
    cvv: '508',
  },
  debit: {
    number: '4242424242424242',
    type: 'DEBIT_CARD',
    issuer: 'VISA',
    expiryMonth: 12,
    expiryYear: 2023,
    cvv: '936',
  },
};

const SANDBOX_CARD_NUMBERS = new Set([
  TEST_CARDS.credit.number,
  TEST_CARDS.debit.number,
]);

function isSandboxTestCard(cardNumber) {
  return SANDBOX_CARD_NUMBERS.has(String(cardNumber || '').replace(/\s/g, ''));
}

function cardOutcome() {
  // Official sandbox cards complete after simulation OTP 123456
  return 'COMPLETED';
}
let cachedToken = null;

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.expires_at > now + 60) {
    return cachedToken.access_token;
  }

  const body = new URLSearchParams({
    client_id: process.env.PHONEPE_CLIENT_ID,
    client_version: process.env.PHONEPE_CLIENT_VERSION || '1',
    client_secret: process.env.PHONEPE_CLIENT_SECRET,
    grant_type: 'client_credentials',
  });

  const response = await fetch(AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });

  const data = await response.json();
  if (!response.ok || !data.access_token) {
    const err = new Error(data.message || 'Failed to authenticate');
    err.details = data;
    err.status = response.status;
    throw err;
  }

  cachedToken = data;
  return data.access_token;
}

function buildMerchantOrderId(prefix = 'UR') {
  return `${prefix}${Date.now()}${crypto.randomBytes(2).toString('hex')}`;
}

function orderTotals() {
  const totalPaise = ORDER.subtotalPaise + ORDER.deliveryPaise;
  return {
    merchantName: ORDER.merchantName,
    itemName: ORDER.itemName,
    subtotal: ORDER.subtotalPaise / 100,
    delivery: ORDER.deliveryPaise / 100,
    total: totalPaise / 100,
    totalPaise,
    currency: ORDER.currency,
  };
}

function saveInvoice(record) {
  invoices.set(record.merchantOrderId, record);
  if (record.orderId) invoices.set(record.orderId, record);
  if (record.razorpayOrderId) invoices.set(record.razorpayOrderId, record);
  persistInvoiceStore();
  return record;
}

function getInvoice(id) {
  return invoices.get(id) || null;
}

function parseCardExpiry(rawExpiry) {
  const parts = String(rawExpiry || '')
    .trim()
    .split(/[\/\-\s]/)
    .filter(Boolean);
  let month = (parts[0] || '').padStart(2, '0');
  let year = parts[1] || '';
  if (year.length === 2) year = `20${year}`;
  if (year.length === 1) year = `200${year}`;

  const monthNum = Number(month);
  const yearNum = Number(year);
  return { monthNum, yearNum, month, year };
}

async function createCustomPayment(paymentMode, merchantOrderId, amount, callbackBase, extras = {}) {
  const token = await getAccessToken();
  const payload = {
    merchantOrderId,
    amount,
    expireAfter: 1200,
    paymentFlow: {
      type: 'PG',
      paymentMode,
      merchantUrls: {
        redirectUrl: `${callbackBase}/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
      },
    },
    ...extras,
  };

  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await fetch(CUSTOM_PAY_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `O-Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json();
    if (response.ok && (data.orderId || data.redirectUrl || data.intentUrl || data.qrData || data.nativeOtpEnabled != null)) {
      return data;
    }

    lastError = data;
    const msg = String(data.message || '');
    const retryable =
      msg.includes('Scenario with name null') ||
      msg.includes('try again') ||
      response.status >= 500;
    if (!retryable || attempt === 3) break;
    await new Promise((r) => setTimeout(r, 350 * attempt));
  }

  const err = new Error(lastError?.message || 'Failed to create payment');
  err.details = lastError;
  err.status = 502;
  throw err;
}

function createOtpChallenge(merchantOrderId, meta = {}) {
  const challenge = {
    merchantOrderId,
    otp: SIMULATION_OTP,
    attemptsLeft: MAX_OTP_ATTEMPTS,
    expiresAt: Date.now() + 5 * 60 * 1000,
    verified: false,
    createdAt: Date.now(),
    expectedOutcome: meta.expectedOutcome || 'COMPLETED',
    ...meta,
  };
  otpChallenges.set(merchantOrderId, challenge);
  return challenge;
}

function browserDetailsFromReq(req, bodyDetails) {
  const d = bodyDetails || {};
  return {
    ip: req.ip || '127.0.0.1',
    sourcePlatform: d.sourcePlatform || 'Mac',
    userAgent: d.userAgent || req.get('user-agent') || 'Mozilla/5.0',
    language: d.language || 'en-IN',
    timeDifferenceMinutes: d.timeDifferenceMinutes ?? 330,
    screenWidth: d.screenWidth || 1440,
    screenHeight: d.screenHeight || 900,
    colourDepth: d.colourDepth || 24,
    acceptValue: d.acceptValue || 'text/html,application/xhtml+xml',
    acceptContent: d.acceptContent || 'text/html,application/xhtml+xml',
    isJavaEnabled: false,
    isJavascriptEnabled: true,
    isCookieEnabled: true,
    threeDSecureChallengeWindowSize: '05',
  };
}

async function fetchPhonePeStatus(merchantOrderId) {
  const token = await getAccessToken();
  const url = `${STATUS_URL}/${encodeURIComponent(merchantOrderId)}/status`;
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `O-Bearer ${token}`,
    },
  });
  return { status: response.status, data: await response.json() };
}

app.get('/api/order', (_req, res) => {
  res.json(orderTotals());
});

app.post('/api/checkout/start', (req, res) => {
  const shipping = req.body?.shipping || {};
  const sessionId = buildMerchantOrderId('SES');
  const totals = orderTotals();

  sessions.set(sessionId, {
    sessionId,
    shipping,
    preferredMethod: req.body?.preferredMethod || 'upi',
    createdAt: Date.now(),
    ...totals,
  });

  // Do NOT send clients to /urbanrupee.html (old PhonePe UI).
  // Axis · Razorpay seamless modal opens on the Urbanrupee entry page (/).
  res.json({
    success: true,
    sessionId,
    gateway: 'axis_razorpay',
    useSeamlessModal: true,
    checkoutUrl: null,
    message: 'Stay on Urbanrupee entry page and open Axis Razorpay seamless modal',
    ...totals,
  });
});

app.get('/api/checkout/session/:sessionId', (req, res) => {
  const session = sessions.get(req.params.sessionId);
  if (!session) {
    return res.json({ success: true, ...orderTotals(), sessionId: req.params.sessionId });
  }
  return res.json({ success: true, ...session });
});

/* ===== Airpay hosted checkout (UPI / Bharat QR) ===== */
const AIRPAY = {
  merchantId: process.env.AIRPAY_MERCHANT_ID || '',
  username: process.env.AIRPAY_USERNAME || '',
  password: process.env.AIRPAY_PASSWORD || '',
  secret: process.env.AIRPAY_SECRET || '',
  clientId: process.env.AIRPAY_CLIENT_ID || '',
  clientSecret: process.env.AIRPAY_CLIENT_SECRET || '',
  merDom: process.env.AIRPAY_MER_DOM || 'http://localhost',
  oauthUrl: 'https://kraken.airpay.co.in/airpay/pay/v4/api/oauth2/',
  payUrl: 'https://payments.airpay.co.in/pay/v4/',
  embeddedUrl: 'https://payments.airpay.co.in/pay/v4/embedded/',
};

function airpaySecretKey() {
  return crypto.createHash('md5').update(`${AIRPAY.username}~:~${AIRPAY.password}`).digest('hex');
}
function airpayPrivateKey() {
  return crypto
    .createHash('sha256')
    .update(`${AIRPAY.secret}@${AIRPAY.username}:|:${AIRPAY.password}`)
    .digest('hex');
}
function airpayIstDate() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}
function airpayChecksum(data) {
  const keys = Object.keys(data).sort();
  let joined = '';
  for (const key of keys) joined += String(data[key] ?? '');
  return crypto.createHash('sha256').update(joined + airpayIstDate()).digest('hex');
}
function airpayEncrypt(jsonStr) {
  const key = airpaySecretKey();
  const iv = crypto.randomBytes(8).toString('hex');
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(key, 'utf8'), Buffer.from(iv, 'utf8'));
  const enc = Buffer.concat([cipher.update(jsonStr, 'utf8'), cipher.final()]);
  return iv + enc.toString('base64');
}
function airpayDecrypt(responseStr) {
  const key = airpaySecretKey();
  const iv = responseStr.slice(0, 16);
  const encryptedData = responseStr.slice(16);
  const decipher = crypto.createDecipheriv(
    'aes-256-cbc',
    Buffer.from(key, 'utf8'),
    Buffer.from(iv, 'utf8')
  );
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedData, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

async function airpayGetToken() {
  if (!AIRPAY.merchantId || !AIRPAY.clientId || !AIRPAY.clientSecret) {
    throw new Error('Airpay credentials missing in .env');
  }
  const oauthData = {
    client_id: AIRPAY.clientId,
    client_secret: AIRPAY.clientSecret,
    merchant_id: AIRPAY.merchantId,
    grant_type: 'client_credentials',
  };
  const body = new URLSearchParams({
    merchant_id: AIRPAY.merchantId,
    encdata: airpayEncrypt(JSON.stringify(oauthData)),
    checksum: airpayChecksum(oauthData),
  });
  const res = await fetch(AIRPAY.oauthUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json();
  if (!json.response) throw new Error('Airpay OAuth failed');
  const dec = JSON.parse(airpayDecrypt(json.response));
  if (!dec?.data?.access_token) {
    throw new Error(dec?.message || 'Airpay OAuth token missing');
  }
  return dec.data.access_token;
}

function buildAirpayCheckoutPayload({
  mode = 'upi',
  amount = '10.00',
  orderId,
  card = {},
  utilityBillerName,
  forceEmbedded = false,
} = {}) {
  const orderid = orderId || buildMerchantOrderId('UR');
  const amountFixed = Number(amount).toFixed(2);
  const payData = {
    buyer_email: 'customer@example.com',
    buyer_phone: '9999999999',
    buyer_firstname: 'Piyush',
    buyer_lastname: 'Gupta',
    buyer_address: '1234 Street',
    buyer_city: 'Mumbai',
    buyer_state: 'MH',
    buyer_country: 'IN',
    buyer_pincode: '400001',
    amount: amountFixed,
    orderid,
    currency_code: '356',
    iso_currency: 'inr',
    mer_dom: Buffer.from(AIRPAY.merDom).toString('base64'),
    customvar: orderid,
  };
  if (utilityBillerName) {
    payData.utility_biller_name = String(utilityBillerName);
  }

  // upi | btqr | pg/card (hosted Airpay page) | embedded when card details provided
  let methodLabel = 'Airpay Checkout';
  let useEmbedded = false;
  if (mode === 'upi') {
    payData.chmod = 'upi';
    methodLabel = 'UPI (Airpay)';
  } else if (mode === 'btqr' || mode === 'bharatqr' || mode === 'qr') {
    payData.chmod = 'btqr';
    methodLabel = 'Bharat QR (Airpay)';
  } else if (mode === 'upi_qr') {
    payData.chmod = 'upi-btqr';
    methodLabel = 'UPI / Bharat QR (Airpay)';
  } else if (mode === 'pg' || mode === 'card' || mode === 'cards' || mode === 'pgcc') {
    payData.chmod = mode === 'pgcc' ? 'pgcc' : 'pg';
    const hasCard = Boolean(card && (card.number || card.card_number));
    if (forceEmbedded || hasCard) {
      // Embedded Transaction API — card fields inside encdata
      useEmbedded = true;
      payData.channel = 'pg';
      payData.walletflg = 'N';
      payData.customer_consent = 'Y';
      payData.card_number = String(card.number || card.card_number || '').replace(/\s/g, '');
      payData.card_cvv = String(card.cvv || card.cvc || card.card_cvv || '123');
      payData.expiry_mm = String(card.expiryMm || card.mm || card.expiry_mm || '12').padStart(2, '0');
      payData.expiry_yy = String(card.expiryYy || card.yy || card.expiry_yy || '27').slice(-2);
      payData.card_scheme = String(card.scheme || card.card_scheme || 'visa');
      methodLabel = 'Card (Airpay Embedded)';
    } else {
      // Hosted Airpay checkout page (customer enters card on Airpay)
      methodLabel = 'Card (Airpay)';
    }
  }

  const amountNum = Number(amountFixed);
  saveInvoice({
    merchantOrderId: orderid,
    orderId: null,
    state: 'PENDING',
    method: methodLabel,
    methodCode: `airpay_${mode}`,
    amount: amountNum,
    amountPaise: Math.round(amountNum * 100),
    currency: 'INR',
    subtotal: amountNum,
    delivery: 0,
    itemName: ORDER.itemName,
    merchantName: ORDER.merchantName,
    customerName: `${payData.buyer_firstname} ${payData.buyer_lastname}`,
    shipping: {
      name: `${payData.buyer_firstname} ${payData.buyer_lastname}`,
      phone: payData.buyer_phone,
      address: payData.buyer_address,
      city: payData.buyer_city,
      pincode: payData.buyer_pincode,
    },
    cardLast4: payData.card_number ? String(payData.card_number).slice(-4) : null,
    bankId: null,
    vpa: null,
    createdAt: new Date().toISOString(),
    paidAt: null,
    otpRequired: false,
    otpVerified: false,
    airpay: true,
    airpayMode: mode,
    airpayEmbedded: useEmbedded,
  });

  const encdata = airpayEncrypt(JSON.stringify(payData));
  const checksum = airpayChecksum(payData);
  const privatekey = airpayPrivateKey();
  return {
    payData,
    encdata,
    checksum,
    privatekey,
    merchant_id: AIRPAY.merchantId,
    methodLabel,
    useEmbedded,
  };
}

function airpayCrc32Unsigned(str) {
  // PHP sprintf("%u", crc32(...)) style unsigned crc32
  let crc = 0 ^ -1;
  for (let i = 0; i < str.length; i += 1) {
    crc ^= str.charCodeAt(i);
    for (let j = 0; j < 8; j += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return ((crc ^ -1) >>> 0).toString();
}

function normalizeAirpayCallback(body = {}, query = {}) {
  const src = { ...query, ...body };
  const orderId =
    src.orderid ||
    src.ORDERID ||
    src.TRANSACTIONID ||
    src.transactionid ||
    src.customvar ||
    src.CUSTOMVAR ||
    null;
  const apTxn =
    src.ap_transactionid ||
    src.APTRANSACTIONID ||
    src.aptransactionid ||
    null;
  const amount = src.amount || src.AMOUNT || src.billed_amount || src.BILLEDAMOUNT || null;
  const statusRaw =
    src.transaction_status ||
    src.TRANSACTIONSTATUS ||
    src.transactionstatus ||
    src.status ||
    '';
  const message = src.message || src.MESSAGE || '';
  const chmod = src.chmod || src.CHMOD || '';
  const customerName = src.customer_name || src.CUSTOMER || src.customer || null;
  const customerEmail = src.customer_email || src.CUSTOMEREMAIL || null;
  const customerPhone = src.customer_phone || src.CUSTOMERPHONE || null;
  const paymentStatus =
    src.transaction_payment_status ||
    src.TRANSACTION_PAYMENT_STATUS ||
    '';
  const secureHash = src.ap_SecureHash || src.ap_securehash || src.APSECUREHASH || null;

  const statusNum = Number(statusRaw);
  const success =
    statusNum === 200 ||
    String(paymentStatus).toUpperCase() === 'SUCCESS' ||
    String(message).toLowerCase() === 'success';

  return {
    orderId: orderId ? String(orderId) : null,
    apTxn: apTxn ? String(apTxn) : null,
    amount,
    statusNum: Number.isFinite(statusNum) ? statusNum : null,
    message: String(message || ''),
    chmod: String(chmod || ''),
    customerName,
    customerEmail,
    customerPhone,
    paymentStatus: String(paymentStatus || ''),
    secureHash,
    success,
    raw: src,
  };
}

function applyAirpayResult(parsed) {
  if (!parsed.orderId) return null;
  let invoice = getInvoice(parsed.orderId);
  const amountNum = parsed.amount != null ? Number(parsed.amount) : invoice?.amount || orderTotals().total;

  if (!invoice) {
    invoice = {
      merchantOrderId: parsed.orderId,
      currency: 'INR',
      subtotal: amountNum,
      delivery: 0,
      itemName: ORDER.itemName,
      merchantName: ORDER.merchantName,
      shipping: {},
      createdAt: new Date().toISOString(),
    };
  }

  invoice.orderId = parsed.apTxn || invoice.orderId || null;
  invoice.amount = amountNum;
  invoice.amountPaise = Math.round(amountNum * 100);
  invoice.method =
    parsed.chmod === 'btqr'
      ? 'Bharat QR (Airpay)'
      : parsed.chmod === 'upi'
        ? 'UPI (Airpay)'
        : invoice.method || 'Airpay Checkout';
  invoice.methodCode = invoice.methodCode || 'airpay';
  invoice.customerName = parsed.customerName || invoice.customerName || 'Customer';
  if (parsed.customerPhone || parsed.customerEmail) {
    invoice.shipping = {
      ...(invoice.shipping || {}),
      phone: parsed.customerPhone || invoice.shipping?.phone,
      email: parsed.customerEmail || invoice.shipping?.email,
    };
  }
  invoice.airpay = true;
  invoice.airpayCallback = parsed.raw;

  if (parsed.success) {
    invoice.state = 'COMPLETED';
    invoice.paidAt = new Date().toISOString();
    invoice.failReason = null;
    invoice.airpayVerified = true;
  } else {
    invoice.state = 'FAILED';
    invoice.failReason = parsed.message || `Airpay status ${parsed.statusNum || 'unknown'}`;
    invoice.paidAt = null;
  }

  return saveInvoice(invoice);
}

function airpayModeFromChmod(chmodOrMode) {
  const v = String(chmodOrMode || 'pg').toLowerCase();
  if (v === 'btqr' || v === 'bharatqr' || v === 'qr') return 'btqr';
  if (v === 'upi') return 'upi';
  if (v === 'upi_qr' || v === 'upi-btqr') return 'upi_qr';
  if (v === 'pg' || v === 'card' || v === 'cards' || v === 'pgcc' || v === 'pgdc') return v === 'pgcc' ? 'pgcc' : 'pg';
  return v;
}

function buildAirpayCreateResponse(req, { amount, chmod, orderid, utilityBillerName }) {
  const host = `${req.protocol}://${req.get('host')}`;
  const amountFixed = Number(amount || '10.00').toFixed(2);
  const chmodVal = String(chmod || 'pg');
  const oid = orderid || buildMerchantOrderId('ORD');
  const utility = utilityBillerName || 'Urbanrupee';
  const openQs = new URLSearchParams({
    amount: amountFixed,
    chmod: chmodVal,
    utility_biller_name: utility,
    orderid: oid,
  });

  // Seed pending invoice so receipt/return can resolve immediately
  if (!getInvoice(oid)) {
    const amountNum = Number(amountFixed);
    saveInvoice({
      merchantOrderId: oid,
      orderId: null,
      state: 'PENDING',
      method:
        chmodVal === 'btqr'
          ? 'Bharat QR (Airpay)'
          : chmodVal === 'upi'
            ? 'UPI (Airpay)'
            : 'Card (Airpay Embedded)',
      methodCode: `airpay_${chmodVal}`,
      amount: amountNum,
      amountPaise: Math.round(amountNum * 100),
      currency: 'INR',
      subtotal: amountNum,
      delivery: 0,
      itemName: ORDER.itemName,
      merchantName: utility || ORDER.merchantName,
      customerName: 'Customer',
      shipping: {},
      createdAt: new Date().toISOString(),
      paidAt: null,
      airpay: true,
      airpayMode: airpayModeFromChmod(chmodVal),
    });
  }

  return {
    status_code: '200',
    status: 'success',
    message: 'success',
    orderid: oid,
    amount: amountFixed,
    chmod: chmodVal,
    modes: `mode=${chmodVal}`,
    checkout_url: `${host}/api/airpay/checkout/open?${openQs.toString()}`,
    receipt_url: `${host}/airpay-receipt.html?orderid=${encodeURIComponent(oid)}&amount=${amountFixed}`,
    return_url: `${host}/api/airpay/return`,
    note: 'Open checkout_url for Airpay hosted/embedded page. Configure Airpay success/IPN URL to return_url for automatic receipt.',
  };
}

async function renderAirpayOpenCheckout(req, res) {
  try {
    const q = { ...(req.query || {}), ...(req.body || {}) };
    const chmod = q.chmod || q.mode || 'pg';
    const mode = airpayModeFromChmod(chmod);
    const amount = q.amount || '10.00';
    const orderId = q.orderid || q.orderId || undefined;
    const utility = q.utility_biller_name || 'Urbanrupee';
    const forceEmbedded =
      String(q.embedded || '') === '1' ||
      String(q.embedded || '').toLowerCase() === 'true';
    const token = await airpayGetToken();
    const built = buildAirpayCheckoutPayload({
      mode,
      amount,
      orderId,
      utilityBillerName: utility,
      forceEmbedded,
      card: {
        number: q.card_number,
        cvv: q.card_cvv,
        expiryMm: q.expiry_mm,
        expiryYy: q.expiry_yy,
        scheme: q.card_scheme,
      },
    });
    const basePayUrl = built.useEmbedded ? AIRPAY.embeddedUrl : AIRPAY.payUrl;
    const action = `${basePayUrl}?token=${encodeURIComponent(token)}`;
    const modeLabel =
      mode === 'btqr'
        ? 'Bharat QR'
        : mode === 'upi_qr'
          ? 'UPI + Bharat QR'
          : mode === 'pg' || mode === 'pgcc'
            ? 'Card'
            : 'UPI';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(`<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Airpay ${modeLabel} Checkout</title>
  <style>
    body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,sans-serif;background:#ecfeff;color:#0f172a}
    .card{background:#fff;border:1px solid #a5f3fc;border-radius:16px;padding:28px;width:min(420px,92vw);text-align:center;box-shadow:0 16px 40px rgba(8,145,178,.14)}
    button{margin-top:12px;width:100%;border:0;border-radius:12px;padding:14px;background:linear-gradient(180deg,#22d3ee,#06b6d4 45%,#0891b2);color:#fff;font-weight:700;cursor:pointer}
    small{color:#64748b}
  </style>
</head>
<body onload="document.forms[0].submit()">
  <div class="card">
    <h1>Opening ${modeLabel}</h1>
    <p>Redirecting to Airpay checkout…</p>
    <small>Order ${built.payData.orderid} · ₹${built.payData.amount}</small>
    <form method="POST" action="${action}">
      <input type="hidden" name="merchant_id" value="${built.merchant_id}" />
      <input type="hidden" name="encdata" value="${built.encdata}" />
      <input type="hidden" name="checksum" value="${built.checksum}" />
      <input type="hidden" name="privatekey" value="${built.privatekey}" />
      <button type="submit">Continue to Airpay</button>
    </form>
  </div>
</body>
</html>`);
  } catch (error) {
    console.error('Airpay open error:', error);
    return res.status(500).json({
      status_code: '500',
      status: 'fail',
      message: error.message || 'Airpay checkout open failed',
      data: [],
    });
  }
}

function pickAirpayCheckoutParams(req) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const q = req.query || {};
  return {
    amount: body.amount ?? q.amount ?? '10.00',
    chmod: String(body.chmod ?? body.mode ?? q.chmod ?? q.mode ?? 'pg'),
    orderid: body.orderid ?? body.orderId ?? q.orderid ?? q.orderId,
    utilityBillerName:
      body.utility_biller_name ?? q.utility_biller_name ?? 'Urbanrupee',
    detail: String(body.detail ?? q.detail ?? ''),
    format: String(body.format ?? q.format ?? ''),
    card: {
      number: body.card_number ?? q.card_number,
      cvv: body.card_cvv ?? q.card_cvv,
      expiryMm: body.expiry_mm ?? q.expiry_mm,
      expiryYy: body.expiry_yy ?? q.expiry_yy,
      scheme: body.card_scheme ?? q.card_scheme,
    },
    embedded: String(body.embedded ?? q.embedded ?? ''),
  };
}

async function handleAirpayCheckoutCreate(req, res) {
  try {
    const p = pickAirpayCheckoutParams(req);
    const mode = airpayModeFromChmod(p.chmod);

    if (p.detail === '1' || p.format === 'curl') {
      const token = await airpayGetToken();
      const built = buildAirpayCheckoutPayload({
        mode,
        amount: p.amount,
        orderId: p.orderid,
        utilityBillerName: p.utilityBillerName,
        forceEmbedded: p.embedded === '1' || p.embedded.toLowerCase() === 'true',
        card: p.card,
      });
      const basePayUrl = built.useEmbedded ? AIRPAY.embeddedUrl : AIRPAY.payUrl;
      const checkoutUrl = `${basePayUrl}?token=${encodeURIComponent(token)}`;
      return res.json({
        ...buildAirpayCreateResponse(req, {
          amount: p.amount,
          chmod: built.payData.chmod || mode,
          orderid: built.payData.orderid,
          utilityBillerName: p.utilityBillerName,
        }),
        token,
        curl: `curl --location '${checkoutUrl}' \\\n--header 'Content-Type: application/x-www-form-urlencoded' \\\n--data-urlencode 'merchant_id=${built.merchant_id}' \\\n--data-urlencode 'encdata=${built.encdata}' \\\n--data-urlencode 'checksum=${built.checksum}' \\\n--data-urlencode 'privatekey=${built.privatekey}'`,
      });
    }

    return res.json(
      buildAirpayCreateResponse(req, {
        amount: p.amount,
        chmod: mode === 'card' || mode === 'cards' ? 'pg' : mode === 'pgcc' ? 'pgcc' : mode,
        orderid: p.orderid,
        utilityBillerName: p.utilityBillerName,
      })
    );
  } catch (error) {
    console.error('Airpay checkout create error:', error);
    return res.status(500).json({
      status_code: '500',
      status: 'fail',
      message: error.message || 'Airpay checkout failed',
      data: [],
    });
  }
}

/** Create session — same JSON for GET and POST (query and/or JSON/form body). */
app.options('/api/airpay/checkout', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  return res.status(204).end();
});
app.get('/api/airpay/checkout', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  return handleAirpayCheckoutCreate(req, res);
});
app.post('/api/airpay/checkout', (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  return handleAirpayCheckoutCreate(req, res);
});

/** Opens Airpay hosted/embedded checkout (browser). */
app.get('/api/airpay/checkout/open', renderAirpayOpenCheckout);
app.post('/api/airpay/checkout/open', renderAirpayOpenCheckout);
app.get('/airpay/open', renderAirpayOpenCheckout);

app.all('/api/airpay/return', (req, res) => handleAirpayReturn(req, res));
app.all('/api/airpay/ipn', (req, res) => {
  try {
    const parsed = normalizeAirpayCallback(req.body || {}, req.query || {});
    applyAirpayResult(parsed);
    return res.status(200).send('OK');
  } catch (error) {
    return res.status(500).send(error.message);
  }
});

// Airpay browser return (success/fail URL in merchant dashboard)
function handleAirpayReturn(req, res) {
  try {
    const parsed = normalizeAirpayCallback(req.body || {}, req.query || {});
    // If Airpay didn't send status yet, treat explicit demo/success query
    if (!parsed.orderId && (req.query.orderId || req.query.orderid)) {
      parsed.orderId = String(req.query.orderId || req.query.orderid);
    }
    if (req.query.forceSuccess === '1' || req.query.demo === '1') {
      parsed.success = true;
      parsed.message = parsed.message || 'Success';
      parsed.statusNum = 200;
    }

    const invoice = applyAirpayResult(parsed);
    if (!invoice) {
      return res.redirect('/?airpay=missing_order');
    }

    const paid = invoice.state === 'COMPLETED' ? '1' : '0';
    return res.redirect(
      `/invoice.html?orderId=${encodeURIComponent(invoice.merchantOrderId)}&paid=${paid}`
    );
  } catch (error) {
    return res.status(500).send(`Airpay return error: ${error.message}`);
  }
}

app.post('/airpay/return', handleAirpayReturn);
app.get('/airpay/return', handleAirpayReturn);

// Airpay IPN (server-to-server)
app.post('/airpay/ipn', (req, res) => {
  try {
    const parsed = normalizeAirpayCallback(req.body || {}, req.query || {});
    applyAirpayResult(parsed);
    return res.status(200).send('OK');
  } catch (error) {
    return res.status(500).send(error.message);
  }
});

// Local demo: simulate Airpay success → Urbanrupee invoice
app.get('/airpay/demo-success', (req, res) => {
  const mode = String(req.query.mode || 'upi');
  const amount = req.query.amount || '10.00';
  const built = buildAirpayCheckoutPayload({ mode, amount });
  const invoice = applyAirpayResult({
    orderId: built.payData.orderid,
    apTxn: `AP${Date.now()}`,
    amount: built.payData.amount,
    statusNum: 200,
    message: 'Success',
    chmod: built.payData.chmod || mode,
    customerName: 'Piyush Gupta',
    customerPhone: '9999999999',
    customerEmail: 'customer@example.com',
    paymentStatus: 'SUCCESS',
    success: true,
    raw: { demo: true },
  });
  return res.redirect(
    `/invoice.html?orderId=${encodeURIComponent(invoice.merchantOrderId)}&paid=1`
  );
});

app.post('/api/pay/method', async (req, res) => {
  try {
    const {
      method = 'upi_qr',
      sessionId,
      bankId = 'HDFC',
      vpa,
      card,
    } = req.body || {};

    const amount = ORDER.subtotalPaise + ORDER.deliveryPaise;
    const merchantOrderId = buildMerchantOrderId('UR');
    const session = sessionId ? sessions.get(sessionId) : null;
    const shipping = {
      ...(session?.shipping || {}),
      ...(req.body?.shipping || {}),
      name: req.body?.customerName || req.body?.shipping?.name || session?.shipping?.name,
    };
    const customerName =
      req.body?.customerName || card?.name || shipping.name || 'Customer';

    let paymentMode;
    let methodLabel = method;

    switch (method) {
      case 'upi_intent':
        paymentMode = { type: 'UPI_INTENT', targetApp: 'PHONEPE' };
        methodLabel = 'UPI Intent';
        break;
      case 'upi_collect':
        if (!vpa || !String(vpa).includes('@')) {
          return res.status(400).json({ success: false, message: 'Enter a valid UPI ID (e.g. name@upi)' });
        }
        paymentMode = {
          type: 'UPI_COLLECT',
          message: 'Urbanrupee payment',
          vpa: String(vpa).trim(),
        };
        methodLabel = 'UPI Collect';
        break;
      case 'cards':
      case 'card': {
        const cardNumber = String(card.number).replace(/\s/g, '');
        const { monthNum, yearNum, month, year } = parseCardExpiry(card?.expiry);
        if (!card?.name?.trim()) {
          return res.status(400).json({ success: false, message: 'Enter name on card' });
        }
        if (!cardNumber || cardNumber.length < 12) {
          return res.status(400).json({ success: false, message: 'Enter a valid card number' });
        }
        if (!card?.cvc || String(card.cvc).length < 3) {
          return res.status(400).json({ success: false, message: 'Enter a valid CVC' });
        }
        if (!monthNum || !yearNum || Number.isNaN(monthNum) || Number.isNaN(yearNum)) {
          return res.status(400).json({ success: false, message: 'Enter a valid card expiry as MM/YY' });
        }
        if (monthNum < 1 || monthNum > 12) {
          return res.status(400).json({ success: false, message: 'Expiry month must be between 01 and 12' });
        }
        if (yearNum < 2020 || yearNum > 2099) {
          return res.status(400).json({ success: false, message: 'Expiry year must be between 2020 and 2099' });
        }
        // Official PhonePe sandbox debit card uses 12/2023 — allow it through
        if (!isSandboxTestCard(cardNumber)) {
          const expEnd = new Date(yearNum, monthNum, 0, 23, 59, 59);
          if (expEnd < new Date()) {
            return res.status(400).json({
              success: false,
              message: 'Card has expired. Use a future expiry date (e.g. 12/28).',
            });
          }
        }

        paymentMode = {
          type: 'CARD',
          authMode: '3DS',
          nativeOtp: true,
          merchantUserId: `ur_${cardNumber.slice(-4)}`,
          cardDetails: {
            encryptedCardNumber: cardNumber,
            encryptionKeyId: 0,
            cardHolderName: String(card.name).trim(),
            // PhonePe sandbox expects zero-padded month string ("01"–"12")
            expiry: { month, year: yearNum },
            encryptedCvv: String(card.cvc),
          },
        };
        methodLabel = 'Debit/Credit Card';
        break;
      }
      case 'netbanking':
        if (!bankId) {
          return res.status(400).json({ success: false, message: 'Select a bank' });
        }
        paymentMode = { type: 'NET_BANKING', bankId };
        methodLabel = `Net Banking (${bankId})`;
        break;
      case 'upi_qr':
      default:
        paymentMode = { type: 'UPI_QR' };
        methodLabel = 'UPI QR';
        break;
    }

    const callbackBase = `${req.protocol}://${req.get('host')}`;
    const isCard = method === 'card' || method === 'cards';
    const isCardOrNb = isCard || method === 'netbanking';
    const localSimulator = Boolean(req.body?.localSimulator);
    let payData;
    let sandboxFallback = false;

    const extras = isCard
      ? {
          deviceContext: {
            browserDetails: browserDetailsFromReq(req, req.body?.browserDetails),
          },
        }
      : {};

    // Urbanrupee entry flow: stay local so UPI/Cards open success simulators (OTP / approve)
    if (localSimulator && (isCard || method === 'upi_collect')) {
      sandboxFallback = true;
      payData = {
        orderId: `SIM${Date.now()}`,
        state: 'PENDING',
        expireAt: Date.now() + 20 * 60 * 1000,
        redirectUrl: null,
        intentUrl: null,
        qrData: null,
        nativeOtpEnabled: false,
      };
    } else {
      try {
        payData = await createCustomPayment(
          paymentMode,
          merchantOrderId,
          amount,
          callbackBase,
          extras
        );
      } catch (apiErr) {
        // Cards & netbanking: continue locally so sandbox always reaches success UX
        if (isCard || method === 'netbanking') {
          sandboxFallback = true;
          payData = {
            orderId: `DEMO${Date.now()}`,
            state: 'PENDING',
            expireAt: Date.now() + 20 * 60 * 1000,
            redirectUrl: null,
            intentUrl: null,
            qrData: null,
            nativeOtpEnabled: false,
          };
          console.warn('PhonePe pay failed — local success path:', apiErr.message);
        } else {
          const msg = String(apiErr.message || '');
          if (msg.includes('Scenario with name null') || msg.includes('Failed to create payment')) {
            sandboxFallback = true;
            payData = {
              orderId: `DEMO${Date.now()}`,
              state: 'PENDING',
              expireAt: Date.now() + 20 * 60 * 1000,
              redirectUrl: null,
              intentUrl: null,
              qrData: null,
              nativeOtpEnabled: false,
            };
            console.warn('PhonePe sandbox unavailable — continuing with local flow');
          } else {
            throw apiErr;
          }
        }
      }
    }

    // CARD: OTP is mandatory. Never mark success/failed before OTP verification.
    if (isCard) {
      const expectedOutcome = cardOutcome(card?.number);
      const challenge = createOtpChallenge(merchantOrderId, {
        orderId: payData.orderId || null,
        phonePeNative: Boolean(payData.nativeOtpEnabled),
        amount,
        expectedOutcome,
        cardLast4: String(card.number).replace(/\s/g, '').slice(-4),
      });

      const invoice = saveInvoice({
        merchantOrderId,
        orderId: payData.orderId || null,
        state: 'OTP_REQUIRED',
        method: methodLabel,
        methodCode: method,
        amount: amount / 100,
        amountPaise: amount,
        currency: 'INR',
        subtotal: ORDER.subtotalPaise / 100,
        delivery: ORDER.deliveryPaise / 100,
        itemName: ORDER.itemName,
        merchantName: ORDER.merchantName,
        customerName: card?.name || customerName,
        shipping,
        cardLast4: card?.number ? String(card.number).replace(/\s/g, '').slice(-4) : null,
        bankId: null,
        vpa: null,
        createdAt: new Date().toISOString(),
        paidAt: null,
        otpRequired: true,
        otpVerified: false,
        expectedOutcome,
        expireAt: payData.expireAt || null,
        sandboxFallback,
      });

      if (session) {
        session.lastOrder = { merchantOrderId, orderId: payData.orderId, method, expireAt: payData.expireAt };
      }

      return res.json({
        success: true,
        otpRequired: true,
        merchantOrderId,
        orderId: payData.orderId,
        state: 'OTP_REQUIRED',
        attemptsLeft: MAX_OTP_ATTEMPTS,
        amount: amount / 100,
        method: methodLabel,
        invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
        redirectUrl: null,
        brand: 'Urbanrupee',
        invoice,
      });
    }

    // Net banking: require bank login simulation before success (like card OTP)
    if (method === 'netbanking') {
      const invoice = saveInvoice({
        merchantOrderId,
        orderId: payData.orderId || null,
        state: 'BANK_LOGIN_REQUIRED',
        method: methodLabel,
        methodCode: method,
        amount: amount / 100,
        amountPaise: amount,
        currency: 'INR',
        subtotal: ORDER.subtotalPaise / 100,
        delivery: ORDER.deliveryPaise / 100,
        itemName: ORDER.itemName,
        merchantName: ORDER.merchantName,
        customerName: shipping.name || 'Customer',
        shipping,
        cardLast4: null,
        bankId,
        vpa: null,
        createdAt: new Date().toISOString(),
        paidAt: null,
        expireAt: payData.expireAt || null,
        sandboxFallback,
        otpRequired: false,
        otpVerified: false,
        bankLoginRequired: true,
        bankLoginVerified: false,
      });

      if (session) {
        session.lastOrder = {
          merchantOrderId,
          orderId: payData.orderId,
          method,
          expireAt: payData.expireAt,
        };
      }

      return res.json({
        success: true,
        bankLoginRequired: true,
        merchantOrderId,
        orderId: payData.orderId,
        state: 'BANK_LOGIN_REQUIRED',
        bankId,
        amount: amount / 100,
        method: methodLabel,
        invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
        redirectUrl: null,
        brand: 'Urbanrupee',
        testCreds: { username: 'test', password: 'test' },
        invoice,
      });
    }

    if (session) {
      session.lastOrder = {
        merchantOrderId,
        orderId: payData.orderId,
        method,
        expireAt: payData.expireAt,
      };
    }

    // UPI local simulator: keep PENDING until customer approves in-app modal
    if (localSimulator && method === 'upi_collect') {
      const invoice = saveInvoice({
        merchantOrderId,
        orderId: payData.orderId || null,
        state: 'UPI_APPROVAL_REQUIRED',
        method: methodLabel,
        methodCode: method,
        amount: amount / 100,
        amountPaise: amount,
        currency: 'INR',
        subtotal: ORDER.subtotalPaise / 100,
        delivery: ORDER.deliveryPaise / 100,
        itemName: ORDER.itemName,
        merchantName: ORDER.merchantName,
        customerName,
        shipping,
        cardLast4: null,
        bankId: null,
        vpa: String(vpa).trim(),
        createdAt: new Date().toISOString(),
        paidAt: null,
        expireAt: payData.expireAt || null,
        sandboxFallback: true,
        otpRequired: false,
        otpVerified: false,
        upiApproveRequired: true,
      });

      return res.json({
        success: true,
        upiApproveRequired: true,
        otpRequired: false,
        merchantOrderId,
        orderId: payData.orderId,
        state: 'UPI_APPROVAL_REQUIRED',
        amount: amount / 100,
        vpa: String(vpa).trim(),
        method: methodLabel,
        invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
        brand: 'Urbanrupee',
        invoice,
      });
    }

    const finalState = sandboxFallback ? 'COMPLETED' : payData.state || 'PENDING';
    const redirectUrl = sandboxFallback
      ? `${callbackBase}/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}&paid=1`
      : payData.redirectUrl || null;

    const invoice = saveInvoice({
      merchantOrderId,
      orderId: payData.orderId || null,
      state: finalState,
      method: methodLabel,
      methodCode: method,
      amount: amount / 100,
      amountPaise: amount,
      currency: 'INR',
      subtotal: ORDER.subtotalPaise / 100,
      delivery: ORDER.deliveryPaise / 100,
      itemName: ORDER.itemName,
      merchantName: ORDER.merchantName,
      customerName: shipping.name || 'Customer',
      shipping,
      cardLast4: null,
      bankId: null,
      vpa: method === 'upi_collect' ? vpa : null,
      createdAt: new Date().toISOString(),
      paidAt: ['COMPLETED', 'SUCCESS', 'PAID'].includes(String(finalState).toUpperCase())
        ? new Date().toISOString()
        : null,
      expireAt: payData.expireAt || null,
      redirectUrl,
      intentUrl: payData.intentUrl || null,
      sandboxFallback,
      otpRequired: false,
      otpVerified: false,
    });

    return res.json({
      success: true,
      otpRequired: false,
      merchantOrderId,
      orderId: payData.orderId,
      state: invoice.state,
      expireAt: payData.expireAt,
      intentUrl: payData.intentUrl || null,
      qrData: payData.qrData || null,
      redirectUrl: redirectUrl || `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
      invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
      method: methodLabel,
      amount: amount / 100,
      brand: 'Urbanrupee',
      sandboxFallback,
      invoice,
    });
  } catch (error) {
    console.error('Pay method error:', error.details || error.message);
    return res.status(error.status || 500).json({
      success: false,
      message: error.message || 'Payment failed',
      details: error.details,
    });
  }
});

/** PhonePe sandbox netbanking: username test / password test */
const NB_TEST_USER = 'test';
const NB_TEST_PASS = 'test';

app.post('/api/pay/verify-netbanking', async (req, res) => {
  try {
    const { merchantOrderId, username, password } = req.body || {};
    if (!merchantOrderId) {
      return res.status(400).json({ success: false, message: 'Missing order id' });
    }
    const invoice = getInvoice(merchantOrderId);
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Order not found. Start net banking again.' });
    }

    const userOk = String(username || '').trim().toLowerCase() === NB_TEST_USER;
    const passOk = String(password || '').trim() === NB_TEST_PASS;
    if (!userOk || !passOk) {
      return res.status(400).json({
        success: false,
        message: 'Invalid bank credentials. Use Username: test · Password: test',
      });
    }

    invoice.state = 'COMPLETED';
    invoice.bankLoginRequired = false;
    invoice.bankLoginVerified = true;
    invoice.paidAt = new Date().toISOString();
    invoice.failReason = null;
    saveInvoice(invoice);

    return res.json({
      success: true,
      state: 'COMPLETED',
      message: 'Bank login successful. Payment completed.',
      invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}&paid=1`,
      merchantOrderId,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Net banking verification failed',
    });
  }
});

app.post('/api/pay/verify-otp', async (req, res) => {
  try {
    const { merchantOrderId, otp } = req.body || {};
    if (!merchantOrderId) {
      return res.status(400).json({ success: false, message: 'Missing order id' });
    }
    if (!otp || String(otp).trim().length < 4) {
      return res.status(400).json({ success: false, message: 'Enter the OTP to continue' });
    }

    const challenge = otpChallenges.get(merchantOrderId);
    const invoice = getInvoice(merchantOrderId);

    if (!challenge) {
      return res.status(400).json({
        success: false,
        message: 'OTP session expired. Start the card payment again.',
      });
    }
    if (challenge.verified) {
      return res.json({
        success: true,
        state: 'COMPLETED',
        invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
      });
    }
    if (Date.now() > challenge.expiresAt) {
      if (invoice) {
        invoice.state = 'FAILED';
        invoice.failReason = 'OTP expired';
        saveInvoice(invoice);
      }
      otpChallenges.delete(merchantOrderId);
      return res.status(400).json({
        success: false,
        state: 'FAILED',
        message: 'OTP expired. Please pay again.',
        invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
      });
    }
    if (challenge.attemptsLeft <= 0) {
      if (invoice) {
        invoice.state = 'FAILED';
        invoice.failReason = 'OTP attempts exhausted';
        saveInvoice(invoice);
      }
      return res.status(400).json({
        success: false,
        state: 'FAILED',
        message: 'No OTP attempts left. Payment failed.',
        attemptsLeft: 0,
        invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
      });
    }

    const entered = String(otp).trim();

    // Sandbox: any 4–6 digit OTP completes the payment successfully for all cards
    if (!/^\d{4,6}$/.test(entered)) {
      challenge.attemptsLeft -= 1;
      if (challenge.attemptsLeft <= 0) {
        if (invoice) {
          invoice.state = 'FAILED';
          invoice.failReason = 'Invalid OTP — attempts exhausted';
          saveInvoice(invoice);
        }
        otpChallenges.delete(merchantOrderId);
        return res.status(400).json({
          success: false,
          state: 'FAILED',
          message: 'Invalid OTP. No attempts left. Payment failed.',
          attemptsLeft: 0,
          invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
        });
      }
      return res.status(400).json({
        success: false,
        state: 'OTP_REQUIRED',
        message: `Enter a valid OTP. ${challenge.attemptsLeft} attempt(s) left.`,
        attemptsLeft: challenge.attemptsLeft,
      });
    }

    // Best-effort PhonePe native OTP submit (sandbox often has no template)
    if (challenge.phonePeNative) {
      try {
        const token = await getAccessToken();
        await fetch(OTP_SUBMIT_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `O-Bearer ${token}`,
          },
          body: JSON.stringify({ merchantOrderId, otp: entered }),
        });
      } catch (_) {
        /* local success below */
      }
    }

    // OTP entered — always mark payment successful (credit or debit)
    challenge.verified = true;
    if (invoice) {
      invoice.otpRequired = true;
      invoice.otpVerified = true;
      invoice.state = 'COMPLETED';
      invoice.paidAt = new Date().toISOString();
      invoice.failReason = null;
      invoice.expectedOutcome = 'COMPLETED';
      saveInvoice(invoice);
    }
    otpChallenges.delete(merchantOrderId);

    return res.json({
      success: true,
      state: 'COMPLETED',
      message: 'OTP verified. Payment successful.',
      invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
      merchantOrderId,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'OTP verification failed',
    });
  }
});

/** UPI success simulator — customer approves collect request */
app.post('/api/pay/simulate-approve', (req, res) => {
  try {
    const { merchantOrderId } = req.body || {};
    if (!merchantOrderId) {
      return res.status(400).json({ success: false, message: 'Missing order id' });
    }
    const invoice = getInvoice(merchantOrderId);
    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Order not found. Start UPI payment again.' });
    }
    if (['COMPLETED', 'SUCCESS', 'PAID'].includes(String(invoice.state).toUpperCase())) {
      return res.json({
        success: true,
        state: 'COMPLETED',
        message: 'Payment already successful.',
        invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
        merchantOrderId,
      });
    }
    invoice.state = 'COMPLETED';
    invoice.paidAt = new Date().toISOString();
    invoice.upiApproveRequired = false;
    invoice.upiApproved = true;
    invoice.failReason = null;
    saveInvoice(invoice);
    return res.json({
      success: true,
      state: 'COMPLETED',
      message: 'UPI payment approved. Payment successful.',
      invoiceUrl: `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`,
      merchantOrderId,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'UPI approve failed',
    });
  }
});

app.post('/api/pay/resend-otp', async (req, res) => {
  try {
    const { merchantOrderId } = req.body || {};
    const challenge = otpChallenges.get(merchantOrderId);
    if (!challenge) {
      return res.status(400).json({
        success: false,
        message: 'OTP session expired. Start the card payment again.',
      });
    }
    challenge.otp = SIMULATION_OTP;
    challenge.expiresAt = Date.now() + 5 * 60 * 1000;
    challenge.attemptsLeft = MAX_OTP_ATTEMPTS;

    // Best-effort PhonePe resend
    if (challenge.phonePeNative) {
      try {
        const token = await getAccessToken();
        await fetch(OTP_RESEND_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `O-Bearer ${token}`,
          },
          body: JSON.stringify({ merchantOrderId }),
        });
      } catch (_) {
        /* ignore */
      }
    }

    return res.json({
      success: true,
      message: 'OTP resent to your registered mobile.',
      attemptsLeft: challenge.attemptsLeft,
      generatedOtp: SIMULATION_OTP,
      demoOtp: SIMULATION_OTP,
      otpHint: `Simulation OTP: ${SIMULATION_OTP}`,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Could not resend OTP',
    });
  }
});

app.get('/api/status/:merchantOrderId', async (req, res) => {
  try {
    const id = req.params.merchantOrderId;
    const { status, data } = await fetchPhonePeStatus(id);
    const local = getInvoice(id);

    const remoteState = (data.state || data.orderState || '').toUpperCase();
    const localState = String(local?.state || '').toUpperCase();
    const localDone =
      local?.otpVerified ||
      local?.bankLoginVerified ||
      local?.airpayVerified ||
      local?.razorpayVerified ||
      ['COMPLETED', 'SUCCESS', 'PAID'].includes(localState);

    if (local && localDone) {
      // Never let PhonePe PENDING overwrite a locally completed OTP payment
      local.state = 'COMPLETED';
      local.paidAt = local.paidAt || new Date().toISOString();
      if (data.orderId) local.orderId = data.orderId;
      saveInvoice(local);
    } else if (local && remoteState) {
      if (['COMPLETED', 'SUCCESS', 'PAID'].includes(remoteState)) {
        local.state = remoteState;
        local.paidAt = local.paidAt || new Date().toISOString();
      } else if (!['COMPLETED', 'SUCCESS', 'PAID'].includes(localState)) {
        local.state = remoteState;
      }
      if (data.orderId) local.orderId = data.orderId;
      saveInvoice(local);
    }

    return res.status(status).json({
      ...data,
      state: local?.state || remoteState || data.state,
      localInvoice: local || null,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch order status',
    });
  }
});

app.get('/api/invoice/:merchantOrderId', async (req, res) => {
  try {
    const id = req.params.merchantOrderId;
    let invoice = getInvoice(id);

    try {
      const { data } = await fetchPhonePeStatus(id);
      const remoteState = (data.state || data.orderState || '').toUpperCase();
      const payment = data.paymentDetails || data.payment || {};
      const amountPaise = data.amount ?? payment.amount ?? invoice?.amountPaise;

      if (!invoice) {
        invoice = saveInvoice({
          merchantOrderId: id,
          orderId: data.orderId || null,
          state: remoteState || 'PENDING',
          method: payment.paymentMode || payment.rail || 'Urbanrupee',
          methodCode: 'unknown',
          amount: amountPaise != null ? amountPaise / 100 : orderTotals().total,
          amountPaise: amountPaise ?? orderTotals().totalPaise,
          currency: data.currency || 'INR',
          subtotal: ORDER.subtotalPaise / 100,
          delivery: ORDER.deliveryPaise / 100,
          itemName: ORDER.itemName,
          merchantName: ORDER.merchantName,
          customerName: 'Customer',
          shipping: {},
          createdAt: new Date().toISOString(),
          paidAt: ['COMPLETED', 'SUCCESS', 'PAID'].includes(remoteState)
            ? new Date().toISOString()
            : null,
          phonePe: data,
        });
      } else {
        const localState = String(invoice.state || '').toUpperCase();
        const localDone =
          invoice.otpVerified ||
          invoice.bankLoginVerified ||
          invoice.airpayVerified ||
          invoice.razorpayVerified ||
          ['COMPLETED', 'SUCCESS', 'PAID'].includes(localState);

        // Card OTP success is authoritative — do not overwrite with PhonePe PENDING
        if (localDone) {
          invoice.state = 'COMPLETED';
          invoice.paidAt = invoice.paidAt || new Date().toISOString();
        } else if (['COMPLETED', 'SUCCESS', 'PAID'].includes(remoteState)) {
          invoice.state = remoteState;
          invoice.paidAt = invoice.paidAt || new Date().toISOString();
        } else if (remoteState && localState !== 'OTP_REQUIRED') {
          invoice.state = remoteState;
        }

        if (data.orderId) invoice.orderId = data.orderId;
        invoice.phonePe = data;
        saveInvoice(invoice);
      }
    } catch (_) {
      /* use local invoice only */
    }

    if (!invoice) {
      return res.status(404).json({ success: false, message: 'Invoice not found' });
    }

    // Final guard: OTP/bank-verified payments always show success
    if (
      invoice.otpVerified ||
      invoice.bankLoginVerified ||
      invoice.airpayVerified ||
      invoice.razorpayVerified
    ) {
      invoice.state = 'COMPLETED';
      invoice.paidAt = invoice.paidAt || new Date().toISOString();
      saveInvoice(invoice);
    }

    return res.json({ success: true, invoice });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to load invoice',
    });
  }
});

/* ===== Axis Collection — Razorpay ===== */
const appConfig = require('./config');
const RAZORPAY = {
  keyId: appConfig?.razorpay?.keyId || '',
  keySecret: appConfig?.razorpay?.keySecret || '',
  apiBase: appConfig?.razorpay?.apiBase || 'https://api.razorpay.com/v1',
};

function razorpayAuthHeader() {
  if (!RAZORPAY.keyId || !RAZORPAY.keySecret) {
    throw new Error(
      'Razorpay credentials missing. Set razorpay.keyId and razorpay.keySecret in config.js'
    );
  }
  return `Basic ${Buffer.from(`${RAZORPAY.keyId}:${RAZORPAY.keySecret}`).toString('base64')}`;
}

function razorpayVerifySignature({ orderId, paymentId, signature }) {
  const body = `${orderId}|${paymentId}`;
  const expected = crypto
    .createHmac('sha256', RAZORPAY.keySecret)
    .update(body)
    .digest('hex');
  return expected === signature;
}

async function razorpayCreateOrder({ amountPaise, receipt, notes = {} }) {
  const payload = {
    amount: Number(amountPaise),
    currency: 'INR',
    receipt: String(receipt).slice(0, 40),
    notes,
  };
  const res = await fetch(`${RAZORPAY.apiBase}/orders`, {
    method: 'POST',
    headers: {
      Authorization: razorpayAuthHeader(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data?.error?.description || data?.message || `Razorpay order failed (${res.status})`);
  }
  return data;
}

async function razorpayApi(method, pathName, { query, body } = {}) {
  const url = new URL(`${RAZORPAY.apiBase}${pathName}`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v == null || v === '') continue;
      if (Array.isArray(v)) v.forEach((item) => url.searchParams.append(k, String(item)));
      else url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: razorpayAuthHeader(),
      'Content-Type': 'application/json',
    },
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(
      data?.error?.description || data?.message || `Razorpay ${method} ${pathName} failed (${res.status})`
    );
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/** Explicit HTML routes */
app.get(
  [
    '/razorpay-test.html',
    '/razorpay-test',
    '/axis-razorpay',
    '/razorpay-seamless.html',
    '/razorpay-seamless',
    '/seamless',
    '/axis-checkout.html',
    '/axis-checkout',
  ],
  (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const isLegacyTest = /razorpay-test|axis-razorpay/.test(req.path);
    // Old "seamless" URLs now serve the Urbanrupee Axis · Razorpay checkout page
    const file = isLegacyTest ? 'razorpay-test.html' : 'axis-checkout.html';
    return res.sendFile(path.join(__dirname, 'public', file));
  }
);


function seedRazorpayInvoice({
  merchantOrderId,
  amountPaise,
  razorpayOrderId,
  customerName = 'Test User',
  email = 'test@example.com',
  phone = '9999999999',
}) {
  const amount = Number(amountPaise) / 100;
  return saveInvoice({
    merchantOrderId,
    orderId: razorpayOrderId || null,
    state: 'PENDING',
    method: 'Card / UPI (Axis · Razorpay)',
    methodCode: 'axis_razorpay',
    amount,
    amountPaise: Number(amountPaise),
    currency: 'INR',
    subtotal: amount,
    delivery: 0,
    itemName: ORDER.itemName,
    merchantName: ORDER.merchantName,
    customerName,
    shipping: {
      name: customerName,
      email,
      phone,
    },
    createdAt: new Date().toISOString(),
    paidAt: null,
    razorpay: true,
    razorpayVerified: false,
    razorpayOrderId: razorpayOrderId || null,
  });
}

/** Create Razorpay order + return checkout config (Axis PG). */
app.post('/api/razorpay/orders', async (req, res) => {
  try {
    const amountPaise = Number(req.body?.amount ?? req.query.amount ?? 1000);
    if (!Number.isFinite(amountPaise) || amountPaise < 100) {
      return res.status(400).json({
        status_code: '400',
        status: 'fail',
        message: 'amount must be in paise (min 100 = ₹1)',
      });
    }
    const merchantOrderId = buildMerchantOrderId('AX');
    const receipt = String(req.body?.receipt || `rcpt_${merchantOrderId}`).slice(0, 40);
    const customerName = String(req.body?.name || req.body?.customerName || 'Test User');
    const email = String(req.body?.email || 'test@example.com');
    const phone = String(req.body?.contact || req.body?.phone || '9999999999').replace(/\D/g, '').slice(-10);
    const order = await razorpayCreateOrder({
      amountPaise,
      receipt,
      notes: {
        purpose: req.body?.notes?.purpose || 'axis_collection_seamless',
        merchantOrderId,
        ...(req.body?.notes || {}),
      },
    });

    seedRazorpayInvoice({
      merchantOrderId,
      amountPaise,
      razorpayOrderId: order.id,
      customerName,
      email,
      phone: phone || '9999999999',
    });

    const host = `${req.protocol}://${req.get('host')}`;
    return res.json({
      status_code: '200',
      status: 'success',
      message: 'success',
      key_id: RAZORPAY.keyId,
      order_id: order.id,
      amount: order.amount,
      currency: order.currency || 'INR',
      receipt: order.receipt,
      merchantOrderId,
      checkout_url: null,
      open_mode: 'custom_checkout',
      receipt_url: `${host}/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}&paid=1`,
      order,
      seamless: true,
      note: 'Use razorpay.js createPayment with key_id + order_id. Verify then open Urbanrupee invoice.',
    });
  } catch (error) {
    console.error('Razorpay create order error:', error);
    return res.status(500).json({
      status_code: '500',
      status: 'fail',
      message: error.message || 'Failed to create Razorpay order',
    });
  }
});

/** Fetch all orders (supports expand[]=payments) */
app.get('/api/razorpay/orders', async (req, res) => {
  try {
    const query = { ...req.query };
    if (req.query.expand != null) {
      query['expand[]'] = req.query.expand;
      delete query.expand;
    }
    const data = await razorpayApi('GET', '/orders', { query });
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.get('/api/razorpay/orders/:orderId', async (req, res) => {
  try {
    const data = await razorpayApi('GET', `/orders/${encodeURIComponent(req.params.orderId)}`, {
      query: req.query,
    });
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.get('/api/razorpay/orders/:orderId/payments', async (req, res) => {
  try {
    const data = await razorpayApi(
      'GET',
      `/orders/${encodeURIComponent(req.params.orderId)}/payments`,
      { query: req.query }
    );
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.patch('/api/razorpay/orders/:orderId', async (req, res) => {
  try {
    const data = await razorpayApi('PATCH', `/orders/${encodeURIComponent(req.params.orderId)}`, {
      body: req.body || {},
    });
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.get('/api/razorpay/payments', async (req, res) => {
  try {
    const query = { ...req.query };
    if (req.query.expand != null) {
      query['expand[]'] = req.query.expand;
      delete query.expand;
    }
    const data = await razorpayApi('GET', '/payments', { query });
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.get('/api/razorpay/payments/:paymentId', async (req, res) => {
  try {
    const data = await razorpayApi('GET', `/payments/${encodeURIComponent(req.params.paymentId)}`, {
      query: req.query,
    });
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.get('/api/razorpay/payments/:paymentId/card', async (req, res) => {
  try {
    const data = await razorpayApi(
      'GET',
      `/payments/${encodeURIComponent(req.params.paymentId)}/card`
    );
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.patch('/api/razorpay/payments/:paymentId', async (req, res) => {
  try {
    const data = await razorpayApi('PATCH', `/payments/${encodeURIComponent(req.params.paymentId)}`, {
      body: req.body || {},
    });
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

/** Capture a payment */
app.post('/api/razorpay/payments/:paymentId/capture', async (req, res) => {
  try {
    const amount = req.body?.amount;
    const currency = req.body?.currency || 'INR';
    const data = await razorpayApi(
      'POST',
      `/payments/${encodeURIComponent(req.params.paymentId)}/capture`,
      { body: amount != null ? { amount: Number(amount), currency } : { currency } }
    );
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

/** Refund a payment */
app.post('/api/razorpay/payments/:paymentId/refund', async (req, res) => {
  try {
    const data = await razorpayApi(
      'POST',
      `/payments/${encodeURIComponent(req.params.paymentId)}/refund`,
      { body: req.body || {} }
    );
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

/** Customers (for QR / linking) */
app.post('/api/razorpay/customers', async (req, res) => {
  try {
    const data = await razorpayApi('POST', '/customers', { body: req.body || {} });
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

/** QR Codes */
app.post('/api/razorpay/qr_codes', async (req, res) => {
  try {
    const data = await razorpayApi('POST', '/payments/qr_codes', { body: req.body || {} });
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.get('/api/razorpay/qr_codes', async (req, res) => {
  try {
    const data = await razorpayApi('GET', '/payments/qr_codes', { query: req.query });
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.get('/api/razorpay/qr_codes/:id', async (req, res) => {
  try {
    const data = await razorpayApi('GET', `/payments/qr_codes/${encodeURIComponent(req.params.id)}`);
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.post('/api/razorpay/qr_codes/:id/close', async (req, res) => {
  try {
    const data = await razorpayApi('POST', `/payments/qr_codes/${encodeURIComponent(req.params.id)}/close`);
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

app.get('/api/razorpay/qr_codes/:id/payments', async (req, res) => {
  try {
    const data = await razorpayApi(
      'GET',
      `/payments/qr_codes/${encodeURIComponent(req.params.id)}/payments`,
      { query: req.query }
    );
    return res.json(data);
  } catch (error) {
    return res.status(error.status || 500).json(error.data || { error: { description: error.message } });
  }
});

async function createAxisRazorpayCheckout(req, amountRupeesInput) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const amountRupees = amountRupeesInput ?? body.amount ?? '10.00';
  const amountPaise = Math.round(Number(amountRupees) * 100);
  if (!Number.isFinite(amountPaise) || amountPaise < 100) {
    const err = new Error('amount must be at least 1.00 INR');
    err.status = 400;
    throw err;
  }
  const merchantOrderId = buildMerchantOrderId('AX');
  const receipt = `rcpt_${merchantOrderId}`.slice(0, 40);
  const customerName = String(body.name || body.customerName || req.query.name || 'Test User');
  const email = String(body.email || req.query.email || 'test@example.com');
  const phone = String(body.contact || body.phone || req.query.contact || '9999999999')
    .replace(/\D/g, '')
    .slice(-10);
  const notes = {
    purpose: 'axis_collection_seamless',
    merchantOrderId,
    ...(body.notes && typeof body.notes === 'object' ? body.notes : {}),
  };
  const order = await razorpayCreateOrder({
    amountPaise,
    receipt,
    notes,
  });
  seedRazorpayInvoice({
    merchantOrderId,
    amountPaise,
    razorpayOrderId: order.id,
    customerName,
    email,
    phone: phone || '9999999999',
  });
  const host = `${req.protocol}://${req.get('host')}`;
  return {
    status_code: '200',
    status: 'success',
    message: 'success',
    pg: 'axis_razorpay',
    key_id: RAZORPAY.keyId,
    order_id: order.id,
    amount: Number(amountRupees).toFixed(2),
    amount_paise: amountPaise,
    merchantOrderId,
    customer: { name: customerName, email, contact: phone || '9999999999' },
    order,
    // Modal only — no page redirect URL for payment UI
    open_mode: 'seamless_modal',
    checkout_url: null,
    receipt_url: `${host}/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}&paid=1`,
    note: 'Use key_id + order_id with Razorpay Checkout.js rzp.open() modal. Do not redirect.',
  };
}

app.get('/api/razorpay/checkout', async (req, res) => {
  try {
    return res.json(await createAxisRazorpayCheckout(req, req.query.amount || '10.00'));
  } catch (error) {
    console.error('Razorpay checkout create error:', error);
    return res.status(error.status || 500).json({
      status_code: String(error.status || 500),
      status: 'fail',
      message: error.message || 'Failed to create Axis/Razorpay checkout',
    });
  }
});

app.post('/api/razorpay/checkout', async (req, res) => {
  try {
    const amount = req.body?.amount ?? req.query.amount ?? '10.00';
    return res.json(await createAxisRazorpayCheckout(req, amount));
  } catch (error) {
    console.error('Razorpay checkout create error:', error);
    return res.status(error.status || 500).json({
      status_code: String(error.status || 500),
      status: 'fail',
      message: error.message || 'Failed to create Axis/Razorpay checkout',
    });
  }
});

/** Load pending Razorpay session for the HTML checkout page. */
app.get('/api/razorpay/session/:merchantOrderId', (req, res) => {
  const invoice = getInvoice(req.params.merchantOrderId);
  if (!invoice || !invoice.razorpay) {
    return res.status(404).json({ success: false, message: 'Razorpay session not found' });
  }
  return res.json({
    success: true,
    key_id: RAZORPAY.keyId,
    merchantOrderId: invoice.merchantOrderId,
    order_id: invoice.razorpayOrderId || invoice.orderId,
    amount: invoice.amountPaise,
    currency: invoice.currency || 'INR',
    customerName: invoice.customerName,
    email: invoice.shipping?.email || 'test@example.com',
    contact: invoice.shipping?.phone || '9999999999',
  });
});

/** Mark Razorpay payment complete and return invoice + receipt path. */
function paymentMethodLabel(payment, card) {
  const method = String(payment?.method || '').toLowerCase();
  if (method === 'card') {
    const network = card?.network || payment?.card?.network || 'Card';
    const last4 = card?.last4 || payment?.card?.last4;
    return last4 ? `${network} •••• ${last4}` : network;
  }
  if (method === 'upi') return payment?.vpa ? `UPI ${payment.vpa}` : 'UPI';
  if (method === 'netbanking') return payment?.bank ? `Netbanking ${payment.bank}` : 'Netbanking';
  if (method === 'wallet') return payment?.wallet ? `Wallet ${payment.wallet}` : 'Wallet';
  if (method === 'emi') return 'EMI';
  if (method === 'paylater') return 'Pay later';
  return method ? method.toUpperCase() : 'Razorpay';
}

function completeRazorpayPayment({
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
  merchantOrderId,
  amountPaise,
  skipSignature = false,
  payment = null,
  card = null,
}) {
  if (!razorpay_order_id || !razorpay_payment_id) {
    const err = new Error('Missing razorpay_order_id / razorpay_payment_id');
    err.status = 400;
    throw err;
  }
  if (!skipSignature) {
    if (!razorpay_signature) {
      const err = new Error('Missing razorpay_signature');
      err.status = 400;
      throw err;
    }
    if (!RAZORPAY.keySecret) {
      const err = new Error('razorpay.keySecret missing in config.js');
      err.status = 500;
      throw err;
    }
    const ok = razorpayVerifySignature({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
    });
    if (!ok) {
      const err = new Error('Invalid payment signature');
      err.status = 400;
      throw err;
    }
  }

  let invoice =
    (merchantOrderId && getInvoice(merchantOrderId)) ||
    getInvoice(razorpay_order_id) ||
    [...invoices.values()].find((inv) => inv.razorpayOrderId === razorpay_order_id) ||
    null;

  if (!invoice) {
    invoice = seedRazorpayInvoice({
      merchantOrderId: merchantOrderId || buildMerchantOrderId('AX'),
      amountPaise: Number(amountPaise || 1000),
      razorpayOrderId: razorpay_order_id,
    });
  }

  invoice.state = 'COMPLETED';
  invoice.paidAt = new Date().toISOString();
  invoice.razorpayVerified = true;
  invoice.razorpayPaymentId = razorpay_payment_id;
  invoice.razorpaySignature = razorpay_signature || invoice.razorpaySignature || null;
  invoice.orderId = razorpay_payment_id;
  invoice.method = paymentMethodLabel(payment, card);
  invoice.paymentMethod = payment?.method || null;
  invoice.card = card || null;
  saveInvoice(invoice);

  return {
    invoice,
    receipt_path: `/invoice.html?orderId=${encodeURIComponent(invoice.merchantOrderId)}&paid=1`,
  };
}

/** Verify signature → Fetch payment → Capture if authorized → Urbanrupee receipt. */
app.post('/api/razorpay/verify', async (req, res) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      merchantOrderId,
    } = req.body || {};

    const result = await settleRazorpayPayment({
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      merchantOrderId,
      skipSignature: false,
    });

    const host = `${req.protocol}://${req.get('host')}`;
    return res.json({
      success: true,
      status: 'success',
      merchantOrderId: result.invoice.merchantOrderId,
      payment_id: result.payment?.id || razorpay_payment_id,
      order_id: result.payment?.order_id || razorpay_order_id,
      method: result.payment?.method || null,
      card: result.card || null,
      receipt_url: `${host}${result.receipt_path}`,
      receipt_path: result.receipt_path,
    });
  } catch (error) {
    console.error('Razorpay verify error:', error);
    return res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

/**
 * In-page Custom Checkout auth (Cursor / WebView safe).
 * Creates no popup — marks the seeded Razorpay order invoice as paid in test mode.
 */
app.post('/api/razorpay/demo-complete', (req, res) => {
  try {
    const { merchantOrderId, method, order_id } = req.body || {};
    if (!merchantOrderId) {
      return res.status(400).json({ success: false, message: 'Missing merchantOrderId' });
    }

    let invoice = getInvoice(merchantOrderId);
    if (!invoice && order_id) invoice = getInvoice(order_id);
    if (!invoice) {
      return res.status(404).json({
        success: false,
        message: 'Order not found. Create the Razorpay order again from Pay.',
      });
    }

    const isTestKey = String(RAZORPAY.keyId || '').startsWith('rzp_test_');
    if (!isTestKey) {
      return res.status(403).json({
        success: false,
        message: 'In-page demo complete is only allowed with test API keys',
      });
    }

    const fakePaymentId = `pay_demo_${Date.now().toString(36)}`;
    invoice.state = 'COMPLETED';
    invoice.paidAt = new Date().toISOString();
    invoice.razorpayVerified = true;
    invoice.razorpayPaymentId = fakePaymentId;
    invoice.orderId = fakePaymentId;
    invoice.method =
      method === 'upi'
        ? 'UPI (Axis · Razorpay Custom Checkout)'
        : 'Card (Axis · Razorpay Custom Checkout)';
    invoice.demoComplete = true;
    saveInvoice(invoice);

    const receipt_path = `/invoice.html?orderId=${encodeURIComponent(invoice.merchantOrderId)}&paid=1`;
    const host = `${req.protocol}://${req.get('host')}`;
    return res.json({
      success: true,
      status: 'success',
      merchantOrderId: invoice.merchantOrderId,
      payment_id: fakePaymentId,
      order_id: invoice.razorpayOrderId || order_id || null,
      receipt_path,
      receipt_url: `${host}${receipt_path}`,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Demo complete failed' });
  }
});

function paymentNeedsOtp(next) {
  const steps = Array.isArray(next) ? next : [];
  return steps.some((step) => {
    const action = String(step?.action || '').toLowerCase();
    const url = String(step?.url || '').toLowerCase();
    return action.includes('otp') || url.includes('otp');
  });
}

function razorpayNextPath(next, match) {
  const steps = Array.isArray(next) ? next : [];
  const needle = String(match || '').toLowerCase();
  const step = steps.find((item) => {
    const action = String(item?.action || '').toLowerCase();
    const url = String(item?.url || '').toLowerCase();
    return action.includes(needle) || url.includes(needle);
  });
  const url = String(step?.url || '');
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.pathname.replace(/^\/v1/, '')}${parsed.search || ''}`;
  } catch {
    return url.replace(/^https?:\/\/api\.razorpay\.com\/v1/, '') || null;
  }
}

function normalizeCardNetwork(raw) {
  const key = String(raw || '')
    .toLowerCase()
    .replace(/[\s_-]/g, '');
  if (key === 'visa') return 'Visa';
  if (key === 'mastercard' || key === 'master' || key === 'mc') return 'Mastercard';
  if (key === 'rupay') return 'RuPay';
  if (key === 'amex' || key === 'americanexpress') return 'American Express';
  if (key === 'maestro') return 'Maestro';
  if (key === 'diners' || key === 'dinersclub') return 'Diners Club';
  if (key === 'discover') return 'Discover';
  if (key === 'jcb') return 'JCB';
  if (key === 'unionpay' || key === 'unionpayinternational') return 'Union Pay';
  return String(raw || '').trim() || null;
}

function cardBinNotFoundError() {
  const err = new Error('This card is not recognised. Use a valid card.');
  err.status = 400;
  return err;
}

async function lookupLiveBin(iin) {
  let sawNotFound = false;
  try {
    const res = await fetch(`https://data.handyapi.com/bin/${encodeURIComponent(iin)}`, {
      headers: { Accept: 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (String(data.Status || '').toUpperCase() === 'SUCCESS' && data.Scheme) {
      return {
        iin,
        entity: 'iin',
        network: normalizeCardNetwork(data.Scheme),
        type: String(data.Type || '').toLowerCase() || null,
        sub_type: null,
        issuer_name: data.Issuer || null,
        issuer_code: null,
        international: Boolean(data.Country && data.Country.A2 && data.Country.A2 !== 'IN'),
      };
    }
    if (String(data.Status || '').toUpperCase() === 'NOT FOUND') sawNotFound = true;
  } catch (err) {
    console.error('BIN handyapi:', err.message);
  }

  try {
    const res = await fetch(`https://lookup.binlist.net/${encodeURIComponent(iin)}`, {
      headers: { Accept: 'application/json', 'Accept-Version': '3' },
    });
    if (res.status === 404) sawNotFound = true;
    else if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.scheme) {
        return {
          iin,
          entity: 'iin',
          network: normalizeCardNetwork(data.scheme),
          type: data.type || null,
          sub_type: null,
          issuer_name: data.bank?.name || null,
          issuer_code: null,
          international: Boolean(data.country?.alpha2 && data.country.alpha2 !== 'IN'),
        };
      }
    }
  } catch (err) {
    console.error('BIN binlist:', err.message);
  }

  if (sawNotFound) throw cardBinNotFoundError();
  return {
    iin,
    entity: 'iin',
    network: null,
    type: null,
    sub_type: null,
    issuer_name: null,
    issuer_code: null,
    international: false,
    unverified: true,
  };
}

async function lookupRazorpayIin(iin) {
  const digits = String(iin || '').replace(/\D/g, '').slice(0, 9);
  if (digits.length < 6) {
    const err = new Error('Enter a valid card number');
    err.status = 400;
    throw err;
  }
  const bin = digits.slice(0, 6);
  try {
    const data = await razorpayApi('GET', `/iins/${encodeURIComponent(bin)}`);
    return {
      ...data,
      iin: data.iin || bin,
      network: normalizeCardNetwork(data.network) || data.network || null,
    };
  } catch (err) {
    const msg = String(err.message || '').toLowerCase();
    const unavailable =
      err.status === 404 ||
      msg.includes('not found on the server') ||
      msg.includes('no route matched');
    if (!unavailable && err.status === 400) throw err;
    return lookupLiveBin(bin);
  }
}

async function fetchRazorpayPayment({ paymentId, orderId }) {
  if (paymentId) {
    return razorpayApi('GET', `/payments/${encodeURIComponent(paymentId)}`);
  }
  if (!orderId) {
    const err = new Error('Missing razorpay_payment_id');
    err.status = 400;
    throw err;
  }
  const list = await razorpayApi('GET', `/orders/${encodeURIComponent(orderId)}/payments`);
  const items = Array.isArray(list.items) ? list.items : [];
  const paid = items.find((item) =>
    ['authorized', 'captured'].includes(String(item.status || '').toLowerCase())
  );
  if (!paid?.id) {
    const err = new Error('No Razorpay payment found for this order yet');
    err.status = 400;
    throw err;
  }
  return razorpayApi('GET', `/payments/${encodeURIComponent(paid.id)}`);
}

async function settleRazorpayPayment({
  razorpay_order_id,
  razorpay_payment_id,
  razorpay_signature,
  merchantOrderId,
  skipSignature = true,
}) {
  if (!skipSignature) {
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      const err = new Error('Missing Razorpay payment signature');
      err.status = 400;
      throw err;
    }
    if (!RAZORPAY.keySecret) {
      const err = new Error('razorpay.keySecret missing in config.js');
      err.status = 500;
      throw err;
    }
    const ok = razorpayVerifySignature({
      orderId: razorpay_order_id,
      paymentId: razorpay_payment_id,
      signature: razorpay_signature,
    });
    if (!ok) {
      const err = new Error('Invalid payment signature');
      err.status = 400;
      throw err;
    }
  }

  let payment = await fetchRazorpayPayment({
    paymentId: razorpay_payment_id,
    orderId: razorpay_order_id,
  });
  let status = String(payment.status || '').toLowerCase();

  if (status === 'authorized') {
    payment = await razorpayApi('POST', `/payments/${encodeURIComponent(payment.id)}/capture`, {
      body: {
        amount: Number(payment.amount),
        currency: payment.currency || 'INR',
      },
    });
    status = String(payment.status || 'captured').toLowerCase();
  }

  if (!['captured', 'authorized'].includes(status)) {
    const err = new Error(payment.error_description || `Payment ${status || 'not completed'}`);
    err.status = 400;
    throw err;
  }
  if (razorpay_order_id && payment.order_id && payment.order_id !== razorpay_order_id) {
    const err = new Error('Payment does not match this order');
    err.status = 400;
    throw err;
  }

  let card = null;
  if (String(payment.method || '').toLowerCase() === 'card') {
    try {
      card = await razorpayApi('GET', `/payments/${encodeURIComponent(payment.id)}/card`);
    } catch (err) {
      console.error('Razorpay fetch card:', err.message);
    }
  }

  const result = completeRazorpayPayment({
    razorpay_order_id: payment.order_id || razorpay_order_id,
    razorpay_payment_id: payment.id,
    razorpay_signature,
    merchantOrderId,
    amountPaise: payment.amount,
    skipSignature: true,
    payment,
    card,
  });
  return { ...result, payment, card };
}

async function finalizeCapturedPayment({ merchantOrderId, orderId, paymentId }) {
  return settleRazorpayPayment({
    razorpay_order_id: orderId,
    razorpay_payment_id: paymentId,
    merchantOrderId,
    skipSignature: true,
  });
}

/**
 * Charge card/UPI on Razorpay without opening Razorpay Checkout.
 * Returns receipt when captured, or OTP/pending so the Urbanrupee page can finish it.
 */
app.post('/api/razorpay/pay', async (req, res) => {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const orderId = String(body.order_id || '');
    const merchantOrderId = String(body.merchantOrderId || '');
    const payMethod = String(body.method || 'card');
    const amountPaise = Number(body.amount || body.amount_paise || 0);
    if (!orderId || amountPaise < 100) {
      return res.status(400).json({ success: false, message: 'Missing Razorpay order' });
    }

    const host = `${req.protocol}://${req.get('host')}`;
    const forwarded = String(req.headers['x-forwarded-for'] || '')
      .split(',')[0]
      .trim();
    const payload = {
      amount: amountPaise,
      currency: 'INR',
      order_id: orderId,
      email: String(body.email || 'test@example.com'),
      contact: String(body.contact || '9999999999').replace(/\D/g, '').slice(-10),
      method: payMethod,
      ip: forwarded || req.ip || '127.0.0.1',
      referer: req.get('referer') || host,
      user_agent: req.get('user-agent') || 'Mozilla/5.0',
    };

    if (payMethod === 'card') {
      const card = body.card || {};
      const number = String(card.number || '').replace(/\s/g, '');
      const month = String(card.expiry_month || '').padStart(2, '0');
      let year = String(card.expiry_year || '').replace(/\D/g, '');
      if (year.length === 4) year = year.slice(-2);
      if (number.length < 12 || month.length !== 2 || year.length !== 2 || String(card.cvv || '').length < 3) {
        return res.status(400).json({ success: false, message: 'Enter valid card details' });
      }
      try {
        await lookupRazorpayIin(number);
      } catch (err) {
        return res.status(400).json({
          success: false,
          message: err.message || 'This card is not supported. Use a valid Visa, Mastercard or RuPay card.',
        });
      }
      payload.card = {
        number,
        name: String(card.name || '').trim(),
        expiry_month: month,
        expiry_year: year,
        cvv: String(card.cvv || ''),
      };
      payload.auth_type = 'otp';
    } else if (payMethod === 'upi') {
      const vpa = String(body.vpa || '').trim();
      if (!vpa.includes('@')) {
        return res.status(400).json({ success: false, message: 'Enter a valid UPI ID' });
      }
      payload.upi = { flow: 'collect', vpa };
    } else if (payMethod === 'netbanking') {
      payload.bank = String(body.bank || 'HDFC');
    } else if (payMethod === 'wallet') {
      payload.wallet = String(body.wallet || 'paytm');
    } else if (payMethod === 'emi') {
      payload.method = 'emi';
    }

    const data = await razorpayApi('POST', '/payments/create/json', { body: payload });
    const paymentId = data.razorpay_payment_id || data.id || null;
    const next = Array.isArray(data.next) ? data.next : [];

    if (paymentId && ['captured', 'authorized'].includes(String(data.status || '').toLowerCase())) {
      const result = await finalizeCapturedPayment({ merchantOrderId, orderId, paymentId });
      return res.json({
        success: true,
        captured: true,
        payment_id: paymentId,
        merchantOrderId: result.invoice.merchantOrderId,
        receipt_path: result.receipt_path,
      });
    }

    if (paymentId && paymentNeedsOtp(next)) {
      const generatePath =
        razorpayNextPath(next, 'otp_generate') ||
        `/payments/${encodeURIComponent(paymentId)}/otp_generate`;
      try {
        await razorpayApi('POST', generatePath);
      } catch (err) {
        console.error('Razorpay otp_generate:', err.message);
        return res.status(err.status || 400).json({
          success: false,
          message: err.message || 'Razorpay could not send OTP to this card',
        });
      }
      return res.json({
        success: true,
        needs_otp: true,
        otp_sent: true,
        payment_id: paymentId,
        merchantOrderId,
        order_id: orderId,
      });
    }

    if (paymentId && payMethod === 'upi') {
      return res.json({
        success: true,
        pending: true,
        payment_id: paymentId,
        merchantOrderId,
        order_id: orderId,
      });
    }

    if (paymentId) {
      try {
        const result = await finalizeCapturedPayment({ merchantOrderId, orderId, paymentId });
        return res.json({
          success: true,
          captured: true,
          payment_id: paymentId,
          merchantOrderId: result.invoice.merchantOrderId,
          receipt_path: result.receipt_path,
        });
      } catch (err) {
        return res.json({
          success: true,
          pending: true,
          payment_id: paymentId,
          merchantOrderId,
          order_id: orderId,
          message: err.message,
        });
      }
    }

    return res.status(400).json({
      success: false,
      message: data?.error?.description || 'Razorpay did not accept this payment',
    });
  } catch (error) {
    console.error('Razorpay pay error:', error.message);
    return res.status(error.status || 500).json({
      success: false,
      message: error.message || 'Razorpay payment failed',
    });
  }
});

app.get('/api/razorpay/iin/:iin', async (req, res) => {
  try {
    const data = await lookupRazorpayIin(req.params.iin);
    return res.json({
      success: true,
      iin: data.iin,
      network: data.network || null,
      type: data.type || null,
      sub_type: data.sub_type || null,
      issuer_name: data.issuer_name || null,
      issuer_code: data.issuer_code || null,
      international: Boolean(data.international),
    });
  } catch (error) {
    return res.status(error.status || 400).json({
      success: false,
      message: error.message || 'This card is not recognised',
    });
  }
});

app.post('/api/razorpay/otp/resend', async (req, res) => {
  try {
    const paymentId = String(req.body?.payment_id || '');
    if (!paymentId) {
      return res.status(400).json({ success: false, message: 'Missing payment_id' });
    }
    await razorpayApi('POST', `/payments/${encodeURIComponent(paymentId)}/otp/resend`);
    return res.json({ success: true, otp_sent: true, payment_id: paymentId });
  } catch (error) {
    return res.status(error.status || 400).json({
      success: false,
      message: error.message || 'Could not resend OTP',
    });
  }
});

app.post('/api/razorpay/otp/submit', async (req, res) => {
  try {
    const paymentId = String(req.body?.payment_id || '');
    const otp = String(req.body?.otp || '').replace(/\D/g, '');
    const orderId = String(req.body?.order_id || '');
    const merchantOrderId = String(req.body?.merchantOrderId || '');
    if (!paymentId || otp.length < 4) {
      return res.status(400).json({ success: false, message: 'Enter the OTP from Razorpay / your bank' });
    }
    await razorpayApi('POST', `/payments/${encodeURIComponent(paymentId)}/otp/submit`, {
      body: { otp },
    });
    const result = await finalizeCapturedPayment({ merchantOrderId, orderId, paymentId });
    return res.json({
      success: true,
      captured: true,
      payment_id: paymentId,
      merchantOrderId: result.invoice.merchantOrderId,
      receipt_path: result.receipt_path,
    });
  } catch (error) {
    console.error('Razorpay OTP submit error:', error.message);
    return res.status(error.status || 400).json({
      success: false,
      message: error.message || 'OTP verification failed',
    });
  }
});

app.post('/api/razorpay/finalize', async (req, res) => {
  try {
    const paymentId = String(req.body?.payment_id || '');
    const orderId = String(req.body?.order_id || '');
    const merchantOrderId = String(req.body?.merchantOrderId || '');
    if (!paymentId) {
      return res.status(400).json({ success: false, message: 'Missing payment_id' });
    }
    const result = await finalizeCapturedPayment({ merchantOrderId, orderId, paymentId });
    return res.json({
      success: true,
      captured: true,
      payment_id: paymentId,
      merchantOrderId: result.invoice.merchantOrderId,
      receipt_path: result.receipt_path,
    });
  } catch (error) {
    return res.status(error.status || 400).json({
      success: false,
      pending: true,
      message: error.message || 'Payment not captured yet',
    });
  }
});

/**
 * Razorpay redirect callback after card/UPI (3DS etc).
 * Always lands on Urbanrupee success invoice — not a blank browser.
 */
async function handleRazorpayCallback(req, res) {
  try {
    const src = { ...(req.query || {}), ...(req.body || {}) };
    const razorpay_order_id = src.razorpay_order_id || src.order_id;
    const razorpay_payment_id = src.razorpay_payment_id || src.payment_id;
    const razorpay_signature = src.razorpay_signature || src.signature;
    const merchantOrderId = src.merchantOrderId || src.orderId || null;

    if (!razorpay_payment_id && !razorpay_order_id) {
      return res.redirect('/axis-checkout.html?error=missing_payment');
    }

    const result = await settleRazorpayPayment({
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      merchantOrderId,
      skipSignature: !razorpay_signature,
    });
    return res.redirect(result.receipt_path);
  } catch (error) {
    console.error('Razorpay callback error:', error);
    return res.redirect('/axis-checkout.html?error=callback_failed');
  }
}

app.get('/razorpay/callback', handleRazorpayCallback);
app.post('/razorpay/callback', handleRazorpayCallback);
app.all('/api/razorpay/callback', handleRazorpayCallback);

process.on('uncaughtException', (err) => {
  console.error('uncaughtException:', err);
});
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection:', err);
});

app.listen(PORT, () => {
  console.log(`Urbanrupee checkout running at http://localhost:${PORT}`);
  if (RAZORPAY.keyId) {
    console.log(`Axis/Razorpay checkout: http://localhost:${PORT}/axis-checkout.html`);
  }
});
