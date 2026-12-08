const params = new URLSearchParams(location.search);
document.getElementById('bad').textContent =
  params.has('locked') ? 'Too many attempts. Try again in 15 minutes.' : params.has('bad') ? 'Access denied.' : '';
