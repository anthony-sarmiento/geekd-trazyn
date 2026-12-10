const params = new URLSearchParams(location.search);
document.getElementById('bad').textContent =
  params.has('locked') ? 'Too many attempts. Try again in 15 minutes.'
  : params.has('bad') ? 'Access denied.'
  : params.has('noname') ? 'Enter your name so the activity log knows who made changes.' : '';
// Remember the name on this device so staff only type the password next time.
const nameBox = document.getElementById('name');
nameBox.value = localStorage.getItem('wraith_name') || '';
(nameBox.value ? document.querySelector('input[name=password]') : nameBox).focus();
nameBox.form.addEventListener('submit', () => localStorage.setItem('wraith_name', nameBox.value.trim()));
