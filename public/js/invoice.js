const params = new URLSearchParams(window.location.search);
const orderId = params.get('orderId');
const forcePaid = params.get('paid') === '1' || params.get('status') === 'COMPLETED';

const els = {
  shell: document.getElementById('invoiceShell'),
  badge: document.getElementById('statusBadge'),
  icon: document.getElementById('heroIcon'),
  title: document.getElementById('title'),
  subtitle: document.getElementById('subtitle'),
  invoiceNo: document.getElementById('invoiceNo'),
  invoiceDate: document.getElementById('invoiceDate'),
  payMethod: document.getElementById('payMethod'),
  txnId: document.getElementById('txnId'),
  customerName: document.getElementById('customerName'),
  customerAddress: document.getElementById('customerAddress'),
  merchantName: document.getElementById('merchantName'),
  itemName: document.getElementById('itemName'),
  itemAmount: document.getElementById('itemAmount'),
  deliveryAmount: document.getElementById('deliveryAmount'),
  subtotal: document.getElementById('subtotal'),
  delivery: document.getElementById('delivery'),
  total: document.getElementById('total'),
};

function money(n) {
  if (n == null || Number.isNaN(Number(n))) return '—';
  return `₹${Number(n).toFixed(2)}`;
}

function formatDate(iso) {
  try {
    return new Date(iso || Date.now()).toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch (_) {
    return '—';
  }
}

function setIcon(kind) {
  if (kind === 'success') {
    els.icon.innerHTML =
      '<svg width="32" height="32" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/><path d="M8 12.5l2.5 2.5L16 9.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  } else if (kind === 'failed') {
    els.icon.innerHTML =
      '<svg width="32" height="32" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/><path d="M9 9l6 6M15 9l-6 6" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
  } else {
    els.icon.innerHTML =
      '<svg width="32" height="32" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="2"/><path d="M12 7v5l3 2" stroke="currentColor" stroke-width="2" fill="none" stroke-linecap="round"/></svg>';
  }
}

function resolveState(invoice) {
  if (
    forcePaid ||
    invoice.otpVerified ||
    invoice.bankLoginVerified ||
    invoice.airpayVerified ||
    invoice.razorpayVerified
  ) {
    return 'COMPLETED';
  }
  return String(invoice.state || 'PENDING').toUpperCase();
}

function fillInvoice(invoice) {
  const state = resolveState(invoice);
  const shipping = invoice.shipping || {};
  const address = [
    shipping.address,
    shipping.city,
    shipping.pin || shipping.pincode,
  ]
    .filter(Boolean)
    .join(', ');

  els.invoiceNo.textContent = invoice.merchantOrderId || orderId || '—';
  els.invoiceDate.textContent = formatDate(invoice.paidAt || invoice.createdAt);
  els.payMethod.textContent = invoice.method || '—';
  els.txnId.textContent = invoice.orderId || invoice.merchantOrderId || '—';
  els.customerName.textContent = invoice.customerName || shipping.name || 'Customer';
  els.customerAddress.textContent = address || '—';
  els.merchantName.textContent = invoice.merchantName || 'Urbanrupee';
  els.itemName.textContent = invoice.itemName || 'Order items';
  els.itemAmount.textContent = money(invoice.subtotal);
  els.deliveryAmount.textContent = money(invoice.delivery);
  els.subtotal.textContent = money(invoice.subtotal);
  els.delivery.textContent = money(invoice.delivery);
  els.total.textContent = money(invoice.amount);

  els.shell.classList.remove('success', 'failed');
  els.badge.classList.remove('success', 'failed', 'pending');

  if (['COMPLETED', 'SUCCESS', 'PAID'].includes(state)) {
    els.shell.classList.add('success');
    els.badge.classList.add('success');
    els.badge.textContent = 'PAID';
    els.title.textContent = 'Payment successful';
    els.subtitle.textContent = 'Your Urbanrupee invoice is ready.';
    setIcon('success');
  } else if (['FAILED', 'ERROR'].includes(state)) {
    els.shell.classList.add('failed');
    els.badge.classList.add('failed');
    els.badge.textContent = 'FAILED';
    els.title.textContent = 'Payment failed';
    els.subtitle.textContent =
      invoice.failReason || 'This invoice was not paid. You can try again from checkout.';
    setIcon('failed');
  } else if (state === 'OTP_REQUIRED') {
    els.badge.classList.add('pending');
    els.badge.textContent = 'OTP PENDING';
    els.title.textContent = 'Awaiting OTP verification';
    els.subtitle.textContent = 'Card payment is not complete until OTP is verified.';
    setIcon('pending');
  } else {
    els.badge.classList.add('pending');
    els.badge.textContent = state || 'PENDING';
    els.title.textContent = 'Payment pending';
    els.subtitle.textContent = 'Waiting for confirmation from the payment network.';
    setIcon('pending');
  }
}

document.getElementById('printBtn').addEventListener('click', () => window.print());

(async function init() {
  if (!orderId) {
    els.badge.textContent = 'MISSING';
    els.badge.classList.add('failed');
    els.title.textContent = 'Invoice not found';
    els.subtitle.textContent = 'No order id was provided.';
    setIcon('failed');
    return;
  }

  try {
    const res = await fetch(`/api/invoice/${encodeURIComponent(orderId)}`);
    const data = await res.json();
    if (!res.ok || !data.invoice) {
      throw new Error(data.message || 'Could not load invoice');
    }

    // If redirected after OTP, prefer success even if remote status lags
    if (forcePaid) {
      data.invoice.state = 'COMPLETED';
      data.invoice.otpVerified = true;
      data.invoice.paidAt = data.invoice.paidAt || new Date().toISOString();
    }

    fillInvoice(data.invoice);

    const state = resolveState(data.invoice);
    if (['COMPLETED', 'SUCCESS', 'PAID', 'FAILED', 'ERROR'].includes(state)) {
      return;
    }

    let tries = 0;
    const timer = setInterval(async () => {
      tries += 1;
      try {
        const again = await fetch(`/api/invoice/${encodeURIComponent(orderId)}`);
        const payload = await again.json();
        if (payload.invoice) {
          if (forcePaid) {
            payload.invoice.state = 'COMPLETED';
            payload.invoice.otpVerified = true;
          }
          fillInvoice(payload.invoice);
        }
        const s = resolveState(payload.invoice || {});
        if (['COMPLETED', 'SUCCESS', 'PAID', 'FAILED', 'ERROR'].includes(s) || tries > 15) {
          clearInterval(timer);
        }
      } catch (_) {
        if (tries > 15) clearInterval(timer);
      }
    }, 3000);
  } catch (err) {
    els.badge.textContent = 'ERROR';
    els.badge.classList.add('failed');
    els.title.textContent = 'Could not load invoice';
    els.subtitle.textContent = err.message || 'Something went wrong.';
    setIcon('failed');
  }
})();
