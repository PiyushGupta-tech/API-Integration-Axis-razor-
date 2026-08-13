/**
 * Urbanrupee entry → Axis Bank · Razorpay custom checkout page → Urbanrupee receipt
 */
const PAY_LABELS = {
  upi: { name: 'UPI', chip: 'UPI', meta: 'Urbanrupee checkout' },
  card: { name: 'Credit / Debit Card', chip: 'CARD', meta: 'Urbanrupee checkout' },
  netbanking: { name: 'Netbanking', chip: 'BANK', meta: 'Urbanrupee checkout' },
  emi: { name: 'EMI', chip: 'EMI', meta: 'Urbanrupee checkout' },
  wallet: { name: 'Wallets', chip: 'WALLET', meta: 'Urbanrupee checkout' },
  paylater: { name: 'Pay later', chip: 'LATER', meta: 'Urbanrupee checkout' },
};

const state = { step: 1, paymentMethod: 'upi', order: null };
const PANEL_NAMES = ['details', 'address', 'payment', 'review'];

function money(n) {
  return `₹${Number(n).toFixed(2)}`;
}

function selectedPaymentMethod() {
  const checked = document.querySelector('input[name="payMethod"]:checked');
  return checked ? checked.value : 'upi';
}

function setStep(step) {
  state.step = step;
  PANEL_NAMES.forEach((name, idx) => {
    const n = idx + 1;
    const panel = document.getElementById(`panel-${name}`);
    if (panel) panel.hidden = n !== step;
    const stepEl = document.querySelector(`.step[data-step="${n}"]`);
    if (!stepEl) return;
    stepEl.classList.remove('active', 'done');
    if (n < step) stepEl.classList.add('done');
    if (n === step) stepEl.classList.add('active');
  });
  document.getElementById('line1')?.classList.toggle('done', step > 1);
  document.getElementById('line2')?.classList.toggle('done', step > 2);
  document.getElementById('line3')?.classList.toggle('done', step > 3);
  if (step === 4) fillReview();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function fillReview() {
  const method = selectedPaymentMethod();
  const meta = PAY_LABELS[method] || PAY_LABELS.upi;
  const name = document.getElementById('custName').value.trim();
  const email = document.getElementById('custEmail').value.trim();
  const phone = document.getElementById('custPhone').value.trim();
  const address = [
    document.getElementById('shipAddress').value.trim(),
    document.getElementById('shipCity').value.trim(),
    document.getElementById('shipPin').value.trim(),
  ]
    .filter(Boolean)
    .join(', ');

  document.getElementById('reviewCustName').textContent = name || '—';
  document.getElementById('reviewCustMeta').textContent = `${email || '—'} · ${phone || '—'}`;
  document.getElementById('reviewPayName').textContent = meta.name;
  document.getElementById('reviewPayMeta').textContent = meta.meta;
  document.querySelector('#reviewPayment .logo-chip').textContent = meta.chip;
  document.getElementById('reviewShipName').textContent = name || '—';
  document.getElementById('reviewShipAddress').textContent = address || '—';
}

function showPayError(msg) {
  const el = document.getElementById('payError');
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.textContent = msg;
}

async function loadOrder() {
  const res = await fetch('/api/order', { cache: 'no-store' });
  state.order = await res.json();
  document.getElementById('subtotalAmt').textContent = money(state.order.subtotal);
  document.getElementById('deliveryAmt').textContent = money(state.order.delivery);
  document.getElementById('totalAmt').textContent = money(state.order.total);
}

function resetPayButton() {
  const btn = document.getElementById('submitOrder');
  if (!btn) return;
  btn.disabled = false;
  btn.textContent = 'Pay with Urbanrupee';
}

/** Open Axis Bank · Razorpay custom checkout page (prefilled from Urbanrupee). */
function openAxisCustomCheckout() {
  const amount = Number(state.order?.total || 159.9).toFixed(2);
  const qs = new URLSearchParams({
    name: document.getElementById('custName').value.trim(),
    email: document.getElementById('custEmail').value.trim(),
    phone: document.getElementById('custPhone').value.replace(/\D/g, '').slice(-10),
    amount,
    method: selectedPaymentMethod(),
    address: document.getElementById('shipAddress').value.trim(),
    city: document.getElementById('shipCity').value.trim(),
    pin: document.getElementById('shipPin').value.trim(),
    from: 'urbanrupee',
  });
  window.location.assign(`/axis-checkout.html?${qs.toString()}`);
}

function submitOrder(e) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  showPayError('');
  const btn = document.getElementById('submitOrder');
  btn.disabled = true;
  btn.textContent = 'Opening checkout…';
  try {
    openAxisCustomCheckout();
  } catch (ex) {
    showPayError(ex.message || 'Could not open Urbanrupee checkout');
    resetPayButton();
  }
}

document.getElementById('detailsContinue').addEventListener('click', () => {
  const name = document.getElementById('custName').value.trim();
  const email = document.getElementById('custEmail').value.trim();
  const phone = document.getElementById('custPhone').value.replace(/\D/g, '');
  if (!name || !email || phone.length < 10) {
    alert('Please enter name, email and a valid 10-digit phone.');
    return;
  }
  setStep(2);
});

document.getElementById('addressContinue').addEventListener('click', () => {
  if (!document.getElementById('shipAddress').value.trim() || !document.getElementById('shipCity').value.trim()) {
    alert('Please fill in your shipping address.');
    return;
  }
  setStep(3);
});

document.getElementById('paymentContinue').addEventListener('click', () => {
  state.paymentMethod = selectedPaymentMethod();
  openAxisCustomCheckout();
});

document.querySelectorAll('.pay-option').forEach((label) => {
  label.addEventListener('click', (e) => {
    e.preventDefault();
    const input = label.querySelector('input[name="payMethod"]');
    if (!input) return;
    input.checked = true;
    state.paymentMethod = input.value;
    openAxisCustomCheckout();
  });
});

document.getElementById('submitOrder').addEventListener('click', submitOrder);

(function initTheme() {
  const btn = document.getElementById('themeToggle');
  if (!btn) return;
  const apply = (theme) => {
    document.documentElement.setAttribute('data-theme', theme);
    try { localStorage.setItem('ur-theme', theme); } catch {}
    btn.setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    btn.setAttribute('title', theme === 'dark' ? 'Light theme' : 'Dark theme');
  };
  apply(document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');
  btn.addEventListener('click', () => {
    apply(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark');
  });
})();

document.getElementById('cancelBtn').addEventListener('click', () => {
  if (state.step > 1) setStep(state.step - 1);
});

document.querySelectorAll('.edit-link').forEach((btn) => {
  btn.addEventListener('click', () => setStep(Number(btn.dataset.goto)));
});

loadOrder()
  .then(() => setStep(1))
  .catch(() => setStep(1));
