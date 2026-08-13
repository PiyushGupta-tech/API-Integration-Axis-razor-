function showRzpFx(mode, title, sub) {
  var el = document.getElementById('rzpFx');
  if (!el) return;
  el.hidden = false;
  el.classList.remove('green', 'fade-out');
  if (mode === 'success') el.classList.add('green');
  var coin = document.getElementById('rzpFxCoin');
  var check = document.getElementById('rzpFxCheck');
  if (coin) coin.hidden = mode === 'success';
  if (check) check.hidden = mode !== 'success';
  var h = document.getElementById('rzpFxTitle');
  var p = document.getElementById('rzpFxSub');
  if (h) h.textContent = title || (mode === 'success' ? 'Payment Successful' : 'Processing payment');
  if (p) p.textContent = sub || (mode === 'success' ? 'Opening your Urbanrupee receipt' : 'Powered by Urbanrupee');
}

function hideRzpFx() {
  var el = document.getElementById('rzpFx');
  if (!el) return;
  el.classList.add('fade-out');
  setTimeout(function () {
    el.hidden = true;
    el.classList.remove('fade-out', 'green');
  }, 420);
}

function wait(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}
