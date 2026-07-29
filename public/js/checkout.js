const PAY_LABELS = {
  upi: { name: 'UPI', meta: 'QR / Intent / UPI ID on Urbanrupee', chip: 'UPI' },
  card: { name: 'Credit / Debit Card', meta: 'Visa · Mastercard · RuPay', chip: 'CARD' },
  netbanking: { name: 'Net Banking', meta: 'Pay via your bank', chip: 'NB' },
};

const state = { step: 1, paymentMethod: 'upi', order: null };

function money(n) {
  return `₹${Number(n).toFixed(2)}`;
}

function selectedPaymentMethod() {
  const checked = document.querySelector('input[name="payMethod"]:checked');
  return checked ? checked.value : 'upi';
}

function setStep(step) {
  state.step = step;
  const names = ['shipping', 'payment', 'review'];
  [1, 2, 3].forEach((n) => {
    document.getElementById(`panel-${names[n - 1]}`).hidden = n !== step;
    const stepEl = document.querySelector(`.step[data-step="${n}"]`);
    stepEl.classList.remove('active', 'done');
    if (n < step) stepEl.classList.add('done');
    if (n === step) stepEl.classList.add('active');
  });
  document.getElementById('line1').classList.toggle('done', step > 1);
  document.getElementById('line2').classList.toggle('done', step > 2);
  if (step === 3) fillReview();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function fillReview() {
  const method = selectedPaymentMethod();
  const meta = PAY_LABELS[method];
  const name = document.getElementById('shipName').value.trim();
  const address = [
    document.getElementById('shipAddress').value.trim(),
    document.getElementById('shipCity').value.trim(),
    document.getElementById('shipPin').value.trim(),
  ]
    .filter(Boolean)
    .join(', ');

  document.getElementById('reviewPayName').textContent = meta.name;
  document.getElementById('reviewPayMeta').textContent = meta.meta;
  document.querySelector('#reviewPayment .logo-chip').textContent = meta.chip;
  document.getElementById('reviewShipName').textContent = name || '—';
  document.getElementById('reviewShipAddress').textContent = address || '—';
}

async function loadOrder() {
  const res = await fetch('/api/order');
  state.order = await res.json();
  document.getElementById('subtotalAmt').textContent = money(state.order.subtotal);
  document.getElementById('deliveryAmt').textContent = money(state.order.delivery);
  document.getElementById('totalAmt').textContent = money(state.order.total);
}

async function submitOrder() {
  const err = document.getElementById('payError');
  const btn = document.getElementById('submitOrder');
  err.hidden = true;
  btn.disabled = true;
  btn.textContent = 'Opening Urbanrupee…';

  try {
    const res = await fetch('/api/checkout/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        preferredMethod: selectedPaymentMethod(),
        shipping: {
          name: document.getElementById('shipName').value.trim(),
          address: document.getElementById('shipAddress').value.trim(),
          city: document.getElementById('shipCity').value.trim(),
          pin: document.getElementById('shipPin').value.trim(),
          phone: document.getElementById('shipPhone').value.trim(),
        },
      }),
    });

    const data = await res.json();
    if (!res.ok || !data.checkoutUrl) {
      throw new Error(data.message || 'Could not open Urbanrupee checkout');
    }

    // Stay on Urbanrupee — never send browser to PhonePe mercury
    window.location.href = data.checkoutUrl;
  } catch (e) {
    err.hidden = false;
    err.textContent = e.message || 'Something went wrong';
    btn.disabled = false;
    btn.textContent = 'Submit Order';
  }
}

document.getElementById('shippingContinue').addEventListener('click', () => {
  if (!document.getElementById('shipName').value.trim() || !document.getElementById('shipAddress').value.trim()) {
    alert('Please fill in your shipping details.');
    return;
  }
  setStep(2);
});

document.getElementById('paymentContinue').addEventListener('click', () => {
  state.paymentMethod = selectedPaymentMethod();
  setStep(3);
});

document.getElementById('submitOrder').addEventListener('click', submitOrder);

document.getElementById('cancelBtn').addEventListener('click', () => {
  if (state.step > 1) setStep(state.step - 1);
});

document.querySelectorAll('.edit-link').forEach((btn) => {
  btn.addEventListener('click', () => setStep(Number(btn.dataset.goto)));
});

loadOrder()
  .then(() => setStep(1))
  .catch(() => setStep(1));
