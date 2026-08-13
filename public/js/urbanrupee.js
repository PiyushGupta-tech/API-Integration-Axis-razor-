const params = new URLSearchParams(window.location.search);
const sessionId = params.get('session') || '';

const state = {
  method: 'upi',
  bankId: null,
  merchantOrderId: null,
  otpOrderId: null,
  expireAt: null,
  pollTimer: null,
  countdownTimer: null,
  pageSeconds: 5 * 60,
  paying: false,
};

const els = {
  totalAmount: document.getElementById('totalAmount'),
  subtotalAmount: document.getElementById('subtotalAmount'),
  deliveryAmount: document.getElementById('deliveryAmount'),
  merchantName: document.getElementById('merchantName'),
  qrImage: document.getElementById('qrImage'),
  qrLoading: document.getElementById('qrLoading'),
  qrLogo: document.getElementById('qrLogo'),
  qrTimer: document.getElementById('qrTimer'),
  pageTimer: document.getElementById('pageTimer'),
  payError: document.getElementById('payError'),
  intentLink: document.getElementById('intentLink'),
  nbPay: document.getElementById('nbPay'),
  cardPay: document.getElementById('cardPay'),
  collectPay: document.getElementById('collectPay'),
};

function money(n) {
  return `₹${Number(n).toFixed(2)}`;
}

function showError(msg) {
  els.payError.hidden = !msg;
  els.payError.textContent = msg || '';
}

function formatTime(totalSeconds) {
  const m = Math.floor(Math.max(0, totalSeconds) / 60);
  const s = Math.floor(Math.max(0, totalSeconds) % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function goInvoice(merchantOrderId, paid = true) {
  const base = `/invoice.html?orderId=${encodeURIComponent(merchantOrderId)}`;
  window.location.href = paid ? `${base}&paid=1` : base;
}

function startCountdowns(expireAt) {
  if (state.countdownTimer) clearInterval(state.countdownTimer);

  const tick = () => {
    let qrSeconds = state.pageSeconds;
    if (expireAt) {
      qrSeconds = Math.max(0, Math.floor((expireAt - Date.now()) / 1000));
    }
    els.qrTimer.textContent = formatTime(qrSeconds);
    els.pageTimer.textContent = formatTime(Math.min(state.pageSeconds, qrSeconds || state.pageSeconds));
    if (qrSeconds <= 0) {
      clearInterval(state.countdownTimer);
      showError('This checkout session expired. Refresh to generate a new QR.');
    }
  };

  tick();
  state.countdownTimer = setInterval(tick, 1000);
  state.pageSeconds = 5 * 60;
}

function setMethod(method) {
  state.method = method;
  document.querySelectorAll('.method').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.method === method);
  });
  document.getElementById('pane-upi').hidden = method !== 'upi';
  document.getElementById('pane-card').hidden = method !== 'card';
  document.getElementById('pane-netbanking').hidden = method !== 'netbanking';
  showError('');
}

async function loadSession() {
  const url = sessionId
    ? `/api/checkout/session/${encodeURIComponent(sessionId)}`
    : '/api/order';
  const res = await fetch(url);
  const data = await res.json();
  if (els.merchantName) els.merchantName.textContent = data.merchantName || 'Urbanrupee';
  els.totalAmount.textContent = money(data.total ?? 159.9);
  els.subtotalAmount.textContent = money(data.subtotal ?? 150);
  els.deliveryAmount.textContent = money(data.delivery ?? 9.9);
  if (els.cardPay) els.cardPay.textContent = `Pay ${money(data.total ?? 159.9)}`;
}

async function createPayment(method, extra = {}) {
  showError('');
  const res = await fetch('/api/pay/method', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, sessionId, ...extra }),
  });
  const data = await res.json();
  if (!res.ok || !data.success) {
    throw new Error(data.message || 'Could not start Urbanrupee payment');
  }
  return data;
}

function renderQr(data) {
  state.merchantOrderId = data.merchantOrderId;
  state.expireAt = data.expireAt || null;

  if (data.qrData) {
    els.qrLoading.hidden = true;
    els.qrImage.hidden = false;
    els.qrLogo.hidden = false;
    els.qrImage.src = data.qrData.startsWith('data:')
      ? data.qrData
      : `data:image/png;base64,${data.qrData}`;
  } else if (data.intentUrl) {
    els.qrLoading.hidden = true;
    els.qrImage.hidden = false;
    els.qrLogo.hidden = false;
    els.qrImage.src = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(data.intentUrl)}`;
  } else {
    els.qrLoading.textContent = 'QR unavailable. Try UPI ID pay below.';
  }

  if (data.intentUrl) {
    els.intentLink.hidden = false;
    els.intentLink.href = data.intentUrl;
  }

  startCountdowns(data.expireAt);
  startStatusPolling(data.merchantOrderId);
}

function startStatusPolling(merchantOrderId) {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = setInterval(async () => {
    try {
      const res = await fetch(`/api/status/${encodeURIComponent(merchantOrderId)}`);
      const data = await res.json();
      const status = (data.state || data.orderState || '').toUpperCase();
      if (['COMPLETED', 'SUCCESS', 'PAID'].includes(status)) {
        clearInterval(state.pollTimer);
        goInvoice(merchantOrderId);
      }
      if (['FAILED', 'ERROR'].includes(status)) {
        clearInterval(state.pollTimer);
        showError('Payment failed. Please try another method.');
      }
    } catch (_) {
      /* keep polling */
    }
  }, 4000);
}

async function initUpiQr() {
  els.qrLoading.hidden = false;
  els.qrLoading.textContent = 'Generating secure QR…';
  els.qrImage.hidden = true;
  els.qrLogo.hidden = true;
  try {
    const data = await createPayment('upi_qr');
    renderQr(data);
  } catch (err) {
    els.qrLoading.textContent = err.message || 'Failed to load QR';
    showError(err.message || 'Failed to load UPI QR');
  }
}

document.querySelectorAll('.method').forEach((btn) => {
  btn.addEventListener('click', () => setMethod(btn.dataset.method));
});

document.getElementById('totalToggle').addEventListener('click', () => {
  const breakdown = document.getElementById('orderBreakdown');
  const open = breakdown.hidden;
  breakdown.hidden = !open;
  document.getElementById('totalToggle').classList.toggle('open', open);
});

els.collectPay.addEventListener('click', async () => {
  const vpa = document.getElementById('vpaInput').value.trim();
  if (!vpa.includes('@')) {
    showError('Enter a valid UPI ID (example: success@ybl)');
    return;
  }
  els.collectPay.disabled = true;
  els.collectPay.textContent = 'Sending…';
  try {
    const data = await createPayment('upi_collect', { vpa });
    startStatusPolling(data.merchantOrderId);
    showError('');
    alert('Collect request sent. Approve it in your UPI app. You will get an invoice after payment.');
  } catch (err) {
    showError(err.message);
  } finally {
    els.collectPay.disabled = false;
    els.collectPay.textContent = 'Verify & Pay';
  }
});

els.cardPay.addEventListener('click', async () => {
  if (state.paying) return;

  const expiryRaw = document.getElementById('cardExpiry').value.trim();
  const name = document.getElementById('cardName').value.trim();
  const number = document.getElementById('cardNumber').value.replace(/\s/g, '');
  const cvc = document.getElementById('cardCvc').value.trim();

  if (!name || !number || !expiryRaw || !cvc) {
    showError('Fill in all card details before paying.');
    return;
  }
  if (!/^\d{2}\/\d{2}$/.test(expiryRaw)) {
    showError('Expiry must be in MM/YY format (e.g. 12/28).');
    return;
  }

  const [mm, yy] = expiryRaw.split('/');
  const monthNum = Number(mm);
  const yearNum = 2000 + Number(yy);
  if (monthNum < 1 || monthNum > 12) {
    showError('Expiry month must be between 01 and 12.');
    return;
  }
  // PhonePe sandbox debit card officially uses 12/23 — allow known test cards
  const sandboxCards = new Set(['4208585190116667', '4242424242424242']);
  if (!sandboxCards.has(number) && new Date(yearNum, monthNum, 0, 23, 59, 59) < new Date()) {
    showError('This card is expired. Use a future date like 06/27.');
    return;
  }

  state.paying = true;
  els.cardPay.disabled = true;
  els.cardPay.textContent = 'Processing…';
  showError('');

  try {
    const data = await createPayment('cards', {
      card: { name, number, expiry: expiryRaw, cvc },
      browserDetails: {
        userAgent: navigator.userAgent,
        language: navigator.language || 'en-IN',
        screenWidth: window.screen.width,
        screenHeight: window.screen.height,
        colourDepth: window.screen.colorDepth || 24,
        timeDifferenceMinutes: -new Date().getTimezoneOffset(),
        sourcePlatform: navigator.platform || 'Mac',
      },
    });

    // OTP is mandatory for cards — never skip to success/invoice
    if (data.otpRequired) {
      openOtpModal(data, number.slice(-4));
      return;
    }

    showError('OTP verification is required for card payments.');
    state.paying = false;
    els.cardPay.disabled = false;
    els.cardPay.textContent = `Pay ${els.totalAmount.textContent}`;
  } catch (err) {
    showError(err.message);
    els.cardPay.disabled = false;
    els.cardPay.textContent = `Pay ${els.totalAmount.textContent}`;
    state.paying = false;
  }
});

function openOtpModal(payData, last4) {
  state.otpOrderId = payData.merchantOrderId;
  state.paying = true;
  document.getElementById('otpAmount').textContent = money(payData.amount ?? 159.9);
  document.getElementById('otpCardLast4').textContent = last4 || '••••';
  document.getElementById('otpAttempts').textContent = `${payData.attemptsLeft ?? 3} attempts left`;
  document.getElementById('otpHint').textContent =
    'Enter the 6-digit OTP sent to your registered mobile.';
  document.getElementById('otpError').hidden = true;
  document.getElementById('otpInput').value = '';
  document.getElementById('otpOverlay').hidden = false;
  setTimeout(() => document.getElementById('otpInput').focus(), 50);
}

function closeOtpModal() {
  document.getElementById('otpOverlay').hidden = true;
  state.otpOrderId = null;
  state.paying = false;
  els.cardPay.disabled = false;
  els.cardPay.textContent = `Pay ${els.totalAmount.textContent}`;
}

document.getElementById('otpCancel').addEventListener('click', () => {
  closeOtpModal();
  showError('Payment cancelled. OTP is mandatory to complete card payment.');
});

document.getElementById('otpResend').addEventListener('click', async () => {
  if (!state.otpOrderId) return;
  const btn = document.getElementById('otpResend');
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    const res = await fetch('/api/pay/resend-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ merchantOrderId: state.otpOrderId }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.message || 'Could not resend OTP');
    document.getElementById('otpError').hidden = true;
    document.getElementById('otpAttempts').textContent = `${data.attemptsLeft ?? 3} attempts left`;
    document.getElementById('otpHint').textContent = 'OTP resent to your registered mobile.';
    document.getElementById('otpInput').value = '';
  } catch (err) {
    const errEl = document.getElementById('otpError');
    errEl.hidden = false;
    errEl.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Resend OTP';
  }
});

document.getElementById('otpSubmit').addEventListener('click', async () => {
  if (!state.otpOrderId) return;
  const otp = document.getElementById('otpInput').value.trim();
  const errEl = document.getElementById('otpError');
  if (!/^\d{4,6}$/.test(otp)) {
    errEl.hidden = false;
    errEl.textContent = 'Enter a valid OTP to continue. Payment cannot complete without OTP.';
    return;
  }

  const btn = document.getElementById('otpSubmit');
  btn.disabled = true;
  btn.textContent = 'Verifying…';
  errEl.hidden = true;

  try {
    const res = await fetch('/api/pay/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ merchantOrderId: state.otpOrderId, otp }),
    });
    const data = await res.json();

    if (!res.ok || !data.success) {
      document.getElementById('otpAttempts').textContent = `${data.attemptsLeft ?? 0} attempts left`;
      errEl.hidden = false;
      errEl.textContent = data.message || 'Invalid OTP';

      if (data.state === 'FAILED') {
        setTimeout(() => {
          window.location.href =
            data.invoiceUrl ||
            `/invoice.html?orderId=${encodeURIComponent(state.otpOrderId)}`;
        }, 900);
        return;
      }

      btn.disabled = false;
      btn.textContent = 'Verify OTP & Pay';
      return;
    }

    // OTP verified — show success invoice (paid=1 locks UI to success)
    const url =
      data.invoiceUrl ||
      `/invoice.html?orderId=${encodeURIComponent(state.otpOrderId)}`;
    const sep = url.includes('?') ? '&' : '?';
    window.location.href = `${url}${sep}paid=1`;
  } catch (err) {
    errEl.hidden = false;
    errEl.textContent = err.message || 'OTP verification failed';
    btn.disabled = false;
    btn.textContent = 'Verify OTP & Pay';
  }
});

document.getElementById('otpInput').addEventListener('input', (e) => {
  e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
});

document.getElementById('otpInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('otpSubmit').click();
});

document.querySelectorAll('.bank').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.bank').forEach((b) => b.classList.remove('selected'));
    btn.classList.add('selected');
    state.bankId = btn.dataset.bank;
    els.nbPay.disabled = false;
  });
});

els.nbPay.addEventListener('click', async () => {
  if (!state.bankId || state.paying) return;
  state.paying = true;
  els.nbPay.disabled = true;
  els.nbPay.textContent = 'Connecting…';
  showError('');

  try {
    const data = await createPayment('netbanking', { bankId: state.bankId });
    if (data.bankLoginRequired) {
      openNbModal(data);
      return;
    }
    goInvoice(data.merchantOrderId, true);
  } catch (err) {
    showError(err.message);
    state.paying = false;
    els.nbPay.disabled = false;
    els.nbPay.textContent = 'Continue to Bank Login';
  }
});

const BANK_NAMES = {
  SBIN: 'SBI',
  HDFC: 'HDFC',
  ICIC: 'ICICI',
  UTIB: 'Axis',
  KKBK: 'Kotak',
  YESB: 'Yes Bank',
};

function openNbModal(payData) {
  state.otpOrderId = payData.merchantOrderId;
  state.paying = true;
  document.getElementById('nbAmount').textContent = money(payData.amount ?? 159.9);
  document.getElementById('nbBankName').textContent =
    BANK_NAMES[payData.bankId] || payData.bankId || state.bankId || 'Bank';
  document.getElementById('nbUser').value = '';
  document.getElementById('nbPass').value = '';
  document.getElementById('nbError').hidden = true;
  document.getElementById('nbOverlay').hidden = false;
  setTimeout(() => document.getElementById('nbUser').focus(), 50);
}

function closeNbModal() {
  document.getElementById('nbOverlay').hidden = true;
  state.otpOrderId = null;
  state.paying = false;
  els.nbPay.disabled = false;
  els.nbPay.textContent = 'Continue to Bank Login';
}

document.getElementById('nbCancel')?.addEventListener('click', () => {
  closeNbModal();
  showError('Bank login cancelled. Net banking requires login to complete payment.');
});

document.getElementById('nbSubmit')?.addEventListener('click', async () => {
  if (!state.otpOrderId) return;
  const username = document.getElementById('nbUser').value.trim();
  const password = document.getElementById('nbPass').value.trim();
  const errEl = document.getElementById('nbError');
  if (!username || !password) {
    errEl.hidden = false;
    errEl.textContent = 'Enter username and password to continue.';
    return;
  }

  const btn = document.getElementById('nbSubmit');
  btn.disabled = true;
  btn.textContent = 'Authorizing…';
  errEl.hidden = true;

  try {
    const res = await fetch('/api/pay/verify-netbanking', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        merchantOrderId: state.otpOrderId,
        username,
        password,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      errEl.hidden = false;
      errEl.textContent = data.message || 'Bank login failed';
      btn.disabled = false;
      btn.textContent = 'Submit & Pay';
      return;
    }
    window.location.href =
      data.invoiceUrl ||
      `/invoice.html?orderId=${encodeURIComponent(state.otpOrderId)}&paid=1`;
  } catch (err) {
    errEl.hidden = false;
    errEl.textContent = err.message || 'Bank login failed';
    btn.disabled = false;
    btn.textContent = 'Submit & Pay';
  }
});

document.getElementById('nbPass')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') document.getElementById('nbSubmit').click();
});

document.getElementById('cardNumber').addEventListener('input', (e) => {
  e.target.value = e.target.value
    .replace(/\D/g, '')
    .slice(0, 16)
    .replace(/(.{4})/g, '$1 ')
    .trim();
});

document.getElementById('cardExpiry').addEventListener('input', (e) => {
  const digits = e.target.value.replace(/\D/g, '').slice(0, 4);
  e.target.value = digits.length <= 2 ? digits : `${digits.slice(0, 2)}/${digits.slice(2)}`;
});

loadSession()
  .then(() => initUpiQr())
  .catch(() => initUpiQr());
