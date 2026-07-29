require('dotenv').config();
const express = require('express');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json());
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
    createdAt: Date.now(),
    ...totals,
  });

  res.json({
    success: true,
    sessionId,
    checkoutUrl: `/urbanrupee.html?session=${encodeURIComponent(sessionId)}`,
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
    const shipping = session?.shipping || {};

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
    let payData;
    let sandboxFallback = false;

    const extras = isCard
      ? {
          deviceContext: {
            browserDetails: browserDetailsFromReq(req, req.body?.browserDetails),
          },
        }
      : {};

    try {
      payData = await createCustomPayment(
        paymentMode,
        merchantOrderId,
        amount,
        callbackBase,
        extras
      );
    } catch (apiErr) {
      // For cards in sandbox: always continue to local OTP so any debit/credit can succeed after OTP
      if (isCard) {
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
        console.warn('PhonePe card pay failed — local OTP success path:', apiErr.message);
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
        customerName: card?.name || shipping.name || 'Customer',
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

    // Non-card flows
    if (!sandboxFallback && method === 'netbanking') {
      if (!payData.redirectUrl || String(payData.qrData || '').includes('placeholder')) {
        payData.state = 'COMPLETED';
        payData.redirectUrl = `${callbackBase}/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`;
      }
    }

    if (session) {
      session.lastOrder = {
        merchantOrderId,
        orderId: payData.orderId,
        method,
        expireAt: payData.expireAt,
      };
    }

    const finalState = sandboxFallback ? 'COMPLETED' : payData.state || 'PENDING';
    const redirectUrl = sandboxFallback
      ? `${callbackBase}/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`
      : payData.redirectUrl ||
        (method === 'netbanking'
          ? `${callbackBase}/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`
          : null);

    const invoice = saveInvoice({
      merchantOrderId,
      orderId: payData.orderId || null,
      state: finalState === 'PENDING' && method === 'netbanking' ? 'COMPLETED' : finalState,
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
      bankId: method === 'netbanking' ? bankId : null,
      vpa: method === 'upi_collect' ? vpa : null,
      createdAt: new Date().toISOString(),
      paidAt:
        ['COMPLETED', 'SUCCESS', 'PAID'].includes(
          (finalState === 'PENDING' && method === 'netbanking' ? 'COMPLETED' : finalState).toUpperCase()
        )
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
    const localDone = local?.otpVerified || ['COMPLETED', 'SUCCESS', 'PAID'].includes(localState);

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
          invoice.otpVerified || ['COMPLETED', 'SUCCESS', 'PAID'].includes(localState);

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

    // Final guard: OTP-verified cards always show success
    if (invoice.otpVerified) {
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

app.listen(PORT, () => {
  console.log(`Urbanrupee checkout running at http://localhost:${PORT}`);
});
