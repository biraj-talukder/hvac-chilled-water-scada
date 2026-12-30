const form = document.getElementById('loginForm');
const usernameInput = document.getElementById('username');
const passwordInput = document.getElementById('password');
const rememberBox = document.getElementById('remember');
const loginButton = document.getElementById('loginButton');
const loginButtonLabel = document.getElementById('loginButtonLabel');
const loginError = document.getElementById('loginError');
const loginErrorText = document.getElementById('loginErrorText');
const cardWrap = document.getElementById('cardWrap');
const capsWarn = document.getElementById('capsWarn');
const logoMark = document.getElementById('logoMark');

const REMEMBER_KEY = 'scada.rememberedUsername';
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// ------------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------------
function showError(message) {
  loginErrorText.textContent = message;
  loginError.classList.remove('hidden');
  loginError.classList.add('flex');
  // restart the shake animation even if it is already applied
  cardWrap.classList.remove('shake');
  void cardWrap.offsetWidth;
  cardWrap.classList.add('shake');
  // logo: brief red "denied" state, shackle jiggles
  logoMark.classList.remove('denied');
  void logoMark.offsetWidth;
  logoMark.classList.add('denied');
  setTimeout(() => logoMark.classList.remove('denied'), 900);
}

function hideError() {
  loginError.classList.add('hidden');
  loginError.classList.remove('flex');
}

function setBusy(busy) {
  loginButton.disabled = busy;
  usernameInput.disabled = busy;
  passwordInput.disabled = busy;
  if (busy) {
    loginButtonLabel.innerHTML = '<span class="spinner"></span><span>Authenticating…</span>';
  } else {
    loginButtonLabel.textContent = 'Login';
  }
}

// ------------------------------------------------------------------
// Remember username (the password is never stored)
// ------------------------------------------------------------------
try {
  const saved = localStorage.getItem(REMEMBER_KEY);
  if (saved) {
    usernameInput.value = saved;
    rememberBox.checked = true;
    passwordInput.focus();
  }
} catch (_) { /* storage blocked - ignore */ }

// ------------------------------------------------------------------
// Show / hide password, Caps Lock warning
// ------------------------------------------------------------------
const toggleBtn = document.getElementById('togglePassword');
toggleBtn.addEventListener('click', () => {
  const show = passwordInput.type === 'password';
  passwordInput.type = show ? 'text' : 'password';
  toggleBtn.setAttribute('aria-pressed', String(show));
  toggleBtn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  document.getElementById('eyeOpen').classList.toggle('hidden', show);
  document.getElementById('eyeShut').classList.toggle('hidden', !show);
  passwordInput.focus();
});

function updateCaps(e) {
  if (typeof e.getModifierState !== 'function') return;
  const on = e.getModifierState('CapsLock');
  capsWarn.classList.toggle('hidden', !on);
  capsWarn.classList.toggle('flex', on);
}
passwordInput.addEventListener('keydown', updateCaps);
passwordInput.addEventListener('keyup', updateCaps);
passwordInput.addEventListener('blur', () => { capsWarn.classList.add('hidden'); capsWarn.classList.remove('flex'); });

// Clear the error as soon as the person starts correcting it
[usernameInput, passwordInput].forEach(el => el.addEventListener('input', hideError));

// ------------------------------------------------------------------
// Card spotlight follows the pointer
// ------------------------------------------------------------------
cardWrap.addEventListener('pointermove', e => {
  const r = cardWrap.getBoundingClientRect();
  cardWrap.style.setProperty('--mx', `${e.clientX - r.left}px`);
  cardWrap.style.setProperty('--my', `${e.clientY - r.top}px`);
});

// ------------------------------------------------------------------
// Ambient background: rising "cold" particles + live clock
// ------------------------------------------------------------------
if (!reducedMotion) {
  const flakes = document.getElementById('flakes');
  for (let i = 0; i < 26; i++) {
    const f = document.createElement('span');
    f.className = 'flake';
    f.style.left = `${Math.random() * 100}%`;
    f.style.animationDuration = `${9 + Math.random() * 14}s`;
    f.style.animationDelay = `${-Math.random() * 20}s`;
    f.style.transform = `scale(${0.5 + Math.random() * 1.4})`;
    flakes.appendChild(f);
  }
}

const clockEl = document.getElementById('clock');
function tickClock() { clockEl.textContent = new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'medium' }); }
tickClock();
setInterval(tickClock, 1000);

// ------------------------------------------------------------------
// Gateway reachability. Any HTTP answer (200 signed in / 401 not) means the
// server is up; only a network failure means it is not.
// ------------------------------------------------------------------
const gwDot = document.getElementById('gwDot');
const gwText = document.getElementById('gwText');

async function checkGateway() {
  try {
    const r = await fetch('/auth/me', { credentials: 'same-origin', cache: 'no-store' });
    gwDot.className = 'w-2 h-2 rounded-full bg-emerald-400';
    gwText.textContent = 'Gateway online';
    return r;
  } catch (_) {
    gwDot.className = 'w-2 h-2 rounded-full bg-red-500 animate-pulse';
    gwText.textContent = 'Gateway unreachable';
    return null;
  }
}

// Already signed in (valid session cookie)? Skip the form.
checkGateway().then(r => {
  if (r && r.ok) window.location.replace('/');
});
setInterval(checkGateway, 10000);
// Back button after signing in can restore this page from memory; if a session exists, leave straight away.
window.addEventListener('pageshow', e => {
  if (e.persisted) checkGateway().then(r => { if (r && r.ok) window.location.replace('/'); });
});

// ------------------------------------------------------------------
// Submit
// ------------------------------------------------------------------
form.addEventListener('submit', async event => {
  event.preventDefault();
  hideError();

  const username = usernameInput.value.trim();
  const password = passwordInput.value;

  if (!username || !password) {
    showError(!username ? 'Enter your username.' : 'Enter your password.');
    (!username ? usernameInput : passwordInput).focus();
    return;
  }

  setBusy(true);
  let succeeded = false;

  try {
    const response = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ username, password })
    });

    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Login failed.');

    try {
      if (rememberBox.checked) localStorage.setItem(REMEMBER_KEY, username);
      else localStorage.removeItem(REMEMBER_KEY);
    } catch (_) { /* ignore */ }

    succeeded = true;
    const mustChange = Boolean(data.user && data.user.mustChangePassword);   // signed in with a temporary password
    logoMark.classList.add('unlocked');   // shackle lifts, mark turns green
    loginButton.classList.remove('from-cyan-600', 'to-blue-600', 'hover:from-cyan-500', 'hover:to-blue-500');
    loginButton.classList.add('from-emerald-600', 'to-emerald-500');
    loginButtonLabel.innerHTML = '<svg class="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg><span>' + (mustChange ? 'Temporary password accepted' : 'Access granted') + '</span>';
    setTimeout(() => window.location.replace('/'), reducedMotion ? 0 : (mustChange ? 1200 : 750));
  } catch (err) {
    const offline = err instanceof TypeError; // fetch() rejects with TypeError on network failure
    showError(offline ? 'Cannot reach the SCADA gateway. Check the network connection and try again.' : err.message);
    passwordInput.value = '';
    if (offline) checkGateway();
  } finally {
    if (!succeeded) {
      setBusy(false);
      (usernameInput.value ? passwordInput : usernameInput).focus();
    }
  }
});

// ------------------------------------------------------------------
// Forgot password - collects username + email, posts to a public
// endpoint. No email is actually sent by this app; a developer sees the
// request as an in-app notification, checks it is genuine, and hands the
// person a one-time temporary password directly.
// ------------------------------------------------------------------
const forgotDialog = document.getElementById('forgotDialog');
const forgotForm = document.getElementById('forgotForm');
const forgotUsername = document.getElementById('forgotUsername');
const forgotEmail = document.getElementById('forgotEmail');
const forgotError = document.getElementById('forgotError');
const forgotSuccess = document.getElementById('forgotSuccess');
const forgotSubmit = document.getElementById('forgotSubmit');
const forgotCancel = forgotDialog.querySelector('[data-close]');

document.getElementById('forgotPasswordLink').addEventListener('click', () => {
  forgotForm.reset();
  // A previous successful request disables every field; bring them all back so the
  // dialog can be used again without reloading the page.
  forgotForm.querySelectorAll('input, button[type="submit"]').forEach(el => { el.disabled = false; });
  forgotError.classList.add('hidden');
  forgotSuccess.classList.add('hidden');
  forgotSubmit.textContent = 'Send request';
  forgotCancel.textContent = 'Cancel';
  forgotUsername.value = usernameInput.value.trim();
  forgotDialog.showModal();
  (forgotUsername.value ? forgotEmail : forgotUsername).focus();
});

forgotDialog.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', () => forgotDialog.close()));
forgotDialog.addEventListener('click', e => { if (e.target === forgotDialog) forgotDialog.close(); });

forgotForm.addEventListener('submit', async event => {
  event.preventDefault();
  forgotError.classList.add('hidden');

  const username = forgotUsername.value.trim();
  const email = forgotEmail.value.trim();
  if (!username || !email) return;

  forgotSubmit.disabled = true;
  forgotSubmit.textContent = 'Sending…';

  try {
    const response = await fetch('/auth/request-reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, email })
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      forgotError.textContent = data.error || 'Could not send the request. Please try again.';
      forgotError.classList.remove('hidden');
      forgotSubmit.disabled = false;
      forgotSubmit.textContent = 'Send request';
      return;
    }

    forgotForm.querySelectorAll('input, button[type="submit"]').forEach(el => el.disabled = true);
    forgotSubmit.textContent = 'Request sent';
    forgotSuccess.textContent = data.message || 'Request sent. A developer or administrator has been notified — please wait for a response.';
    forgotSuccess.classList.remove('hidden');
    forgotCancel.textContent = 'Close';
    forgotCancel.focus();
  } catch (_) {
    forgotError.textContent = 'Cannot reach the SCADA gateway. Check the network connection and try again.';
    forgotError.classList.remove('hidden');
    forgotSubmit.disabled = false;
    forgotSubmit.textContent = 'Send request';
  }
});
