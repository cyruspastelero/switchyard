// Login page behaviour. Kept in its own file so the page needs no inline script.
(function() {
  var form = document.getElementById('login-form');
  var input = document.getElementById('code-input');
  var error = document.getElementById('login-error');

  var checking = false;
  var opening = false;

  form.addEventListener('submit', function(e) {
    e.preventDefault();
    if (checking) return;
    var code = input.value.trim();
    if (!/^\d{6}$/.test(code)) {
      error.textContent = 'Enter the 6-digit code';
      return;
    }
    checking = true;
    input.readOnly = true;
    error.textContent = 'Checking the code\u2026';
    error.style.color = 'var(--text-muted)';

    fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code }),
      credentials: 'include',
    })
      .then(function(res) {
        error.style.color = '';
        if (res.ok) {
          opening = true;
          error.textContent = 'Opening dashboard…';
          window.location.replace('/');
        } else if (res.status === 429) {
          error.textContent = 'Too many attempts. Wait 15 minutes.';
          input.value = '';
        } else if (res.status === 401) {
          error.textContent = 'Wrong code. Copy the current one from the Switchyard menu and try again.';
          input.value = '';
          input.focus();
        } else {
          error.textContent = 'Server error (' + res.status + '). Try again.';
          input.value = '';
          input.focus();
        }
      })
      .catch(function(err) {
        error.style.color = '';
        error.textContent = 'Cannot reach the server. Check that Switchyard is running and try again.';
      })
      .finally(function() {
        if (opening) return;
        input.readOnly = false;
        checking = false;
      });
  });

  // Auto-submit when 6 digits entered
  input.addEventListener('input', function() {
    input.value = input.value.replace(/\D/g, '').slice(0, 6);
    if (input.value.length === 6) {
      form.dispatchEvent(new Event('submit'));
    }
  });

  // Already signed in (for example after following a link from another site, which never carries
  // the session cookie): go straight to the dashboard.
  fetch('/api/dashboard', { credentials: 'same-origin' }).then(function(res) {
    if (res.ok) window.location.replace('/');
  }).catch(function() { /* server not reachable: stay on the login page */ });
})();
