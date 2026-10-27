/* Opens Razorpay Checkout. Benefits activate only from the server-verified webhook, never from this callback. */
(() => {
  const cfg = document.getElementById("razorpay-config");
  if (!cfg || typeof window.Razorpay !== "function") return;
  const d = cfg.dataset;
  const rzp = new window.Razorpay({
    key: d.key, order_id: d.order, amount: Number(d.amount), currency: d.currency, name: d.name,
    prefill: { email: d.email }, theme: { color: "#2a547e" },
    handler: () => { location.href = d.return; },
    modal: { ondismiss: () => { location.href = d.return; } },
  });
  rzp.open();
})();
