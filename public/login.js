// The login page carries its own strings and its own form logic, in one file
// so the page runs under script-src 'self' with no inline exception.

  // Login stays a static page. It carries the handful of strings it needs so it
  // never depends on the app bundle having loaded.
  (function () {
    var D = {
      ar: { loginTitle: 'Instinct Dashboard', loginBody: 'الصفحة دي فيها شغل ومحادثات خاصة. اكتب الباسورد مرة واحدة وهتفضل داخلة على الجهاز ده.', loginLabel: 'الباسورد', loginButton: 'دخول', loginWrong: 'كلمة السر غلط.', loginThrottled: 'محاولات كتير، استنى شوية.', loginOffline: 'مش قادر أوصل للسيرفر.', dir: 'rtl' },
      en: { loginTitle: 'Instinct Dashboard', loginBody: 'This page holds private work and conversations. Enter the password once and this device stays signed in.', loginLabel: 'Password', loginButton: 'Sign in', loginWrong: 'Wrong password.', loginThrottled: 'Too many attempts, wait a minute.', loginOffline: 'Cannot reach the server.', dir: 'ltr' }
    };
    var lang = 'ar';
    function t(k) { return (D[lang] && D[lang][k]) || D.en[k] || k; }
    function detectLang() {
      var q = new URLSearchParams(location.search).get('lang');
      if (q && D[q]) return q;
      try { var s = localStorage.getItem('dash.lang'); if (s && D[s]) return s; } catch (e) {}
      var n = (navigator.language || 'ar').slice(0, 2).toLowerCase();
      return D[n] ? n : 'ar';
    }
    function setLang(next) {
      lang = D[next] ? next : 'en';
      document.documentElement.lang = lang;
      document.documentElement.dir = D[lang].dir;
      try { localStorage.setItem('dash.lang', lang); } catch (e) {}
      return lang;
    }
    function getLang() { return lang; }
    window.DashI18n = { t: t, setLang: setLang, getLang: getLang, detectLang: detectLang };
  })();

(function () {
  const { t, setLang, getLang, detectLang } = window.DashI18n;
  setLang(detectLang());

  // The labels are in the page, not in the app bundle: fill them here or the
  // form renders as an empty box and an empty button.
  function paint() {
    document.querySelectorAll('[data-i18n]').forEach((n) => {
      const key = n.getAttribute('data-i18n');
      const text = t(key);
      if (text && text !== key) n.textContent = text;
    });
    document.title = t('loginTitle');
  }
  paint();

  document.querySelectorAll('[data-lang-switch]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setLang(getLang() === 'ar' ? 'en' : 'ar');
      paint();
      document.getElementById('e').textContent = '';
    });
  });

  const f = document.getElementById('f');
  f.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = document.getElementById('b');
    const err = document.getElementById('e');
    btn.disabled = true; err.textContent = '';
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: document.getElementById('p').value }),
      });
      if (res.ok) { location.replace('/'); return; }
      const data = await res.json().catch(() => ({}));
      err.textContent = res.status === 429 ? t('loginThrottled') : t('loginWrong');
      if (data.error && res.status !== 401 && res.status !== 429) err.textContent = data.error;
    } catch {
      err.textContent = t('loginOffline');
    } finally {
      btn.disabled = false;
    }
  });
})();
