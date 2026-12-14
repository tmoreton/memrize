// Loaded only on canonical, public memrize.ai pages. Never queue activity before opt-in.
const id = document.querySelector('script[data-measurement-id]')?.dataset.measurementId;
const canonical = document.querySelector('link[rel="canonical"]')?.href;
const storageKey = 'memrize.public.analytics.v1';
const lifetime = 180 * 24 * 60 * 60;

function preference() {
  try {
    const choice = JSON.parse(localStorage.getItem(storageKey));
    if (choice?.expires > Date.now() && typeof choice.allow === 'boolean') return choice.allow;
  } catch { /* Storage may be unavailable. Leave analytics off until the visitor chooses. */ }
  return null;
}

function pageDetails() {
  // Report the clean route and referring origin. Never send pasted URLs, account paths or fragments.
  const details = { page_location: canonical, page_referrer: '' };
  if (document.referrer) {
    const referrer = new URL(document.referrer);
    if (['http:', 'https:'].includes(referrer.protocol) && referrer.origin !== location.origin) {
      details.page_referrer = referrer.origin + '/';
    }
  }
  const params = new URLSearchParams(location.search);
  for (const [key, field] of [['utm_source', 'campaign_source'], ['utm_medium', 'campaign_medium'], ['utm_campaign', 'campaign_name']]) {
    const value = params.get(key);
    if (key === 'utm_source' && value === 'chatgpt.com') details[field] = 'chatgpt';
    else if (value && /^[a-z0-9][a-z0-9_-]{0,63}$/iu.test(value)) details[field] = value;
  }
  return details;
}

function setupAnalytics() {
  const panel = document.getElementById('analytics-choice');
  const settings = document.getElementById('analytics-settings');
  const allow = document.getElementById('analytics-allow');
  const decline = document.getElementById('analytics-decline');
  const disable = 'ga-disable-' + id;
  let loaded = false;
  let enabled = false;

  function gtag() { window.dataLayer.push(arguments); }

  function apply(choice) {
    panel.hidden = choice !== null;
    enabled = choice === true;
    window[disable] = !enabled;
    if (!enabled) {
      if (loaded) gtag('consent', 'update', { analytics_storage: 'denied' });
      if (loaded || choice === false) {
        for (const name of ['_ga', '_ga_' + id.slice(2)]) {
          document.cookie = name + '=; Max-Age=0; Path=/; Domain=memrize.ai; Secure; SameSite=Lax';
        }
      }
      return;
    }
    if (loaded) {
      gtag('consent', 'update', { analytics_storage: 'granted' });
      return;
    }
    loaded = true;
    window.dataLayer = window.dataLayer || [];
    window.gtag = gtag;
    gtag('consent', 'default', {
      analytics_storage: 'granted', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied',
    });
    gtag('js', new Date());
    gtag('config', id, {
      ...pageDetails(), allow_google_signals: false, allow_ad_personalization_signals: false,
      cookie_domain: 'memrize.ai', cookie_expires: lifetime, cookie_update: false, cookie_flags: 'SameSite=Lax;Secure',
    });
    const script = document.createElement('script');
    script.async = true;
    script.src = 'https://www.googletagmanager.com/gtag/js?id=' + id;
    document.head.append(script);
  }

  if (navigator.globalPrivacyControl || navigator.doNotTrack === '1') {
    apply(false);
    return;
  }
  settings.hidden = false;
  settings.addEventListener('click', () => {
    panel.hidden = false;
    (enabled ? allow : decline).focus();
  });
  function choose(value) {
    try {
      localStorage.setItem(storageKey, JSON.stringify({ allow: value, expires: Date.now() + lifetime * 1000 }));
    } catch { /* This choice applies to the current page only. */ }
    apply(value);
  }
  allow.addEventListener('click', () => choose(true));
  decline.addEventListener('click', () => choose(false));
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) apply(preference());
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) apply(preference());
  });
  apply(preference());

  document.addEventListener('prompt-copied', () => {
    if (enabled) gtag('event', 'setup_prompt_copy');
  });
  const demo = document.getElementById('handoff-demo');
  function countDemo() {
    if (!enabled) return;
    gtag('event', 'handoff_demo_play');
    demo.removeEventListener('playing', countDemo);
  }
  demo?.addEventListener('playing', countDemo);
  document.addEventListener('click', event => {
    if (!enabled) return;
    const link = event.target.closest('a[href]');
    if (!link) return;
    if (link.origin === location.origin) {
      if (link.pathname === '/integrations/mcp') gtag('event', 'mcp_guide_click');
      if (link.href === location.origin + '/guides/share-memory-claude-code-codex#start-in-your-agent') {
        gtag('event', 'handoff_click');
      }
      if (link.pathname === '/signup') gtag('event', 'signup_click');
      if (link.pathname === '/chatgpt') gtag('event', 'chatgpt_setup_click');
      if (link.pathname === '/download/memeriz.zip') gtag('event', 'source_download_click');
    } else if (link.origin === 'https://github.com' && link.pathname === '/tmoreton/memrize') {
      gtag('event', 'github_click');
    }
  });
}

if (location.origin === 'https://memrize.ai' && canonical === location.origin + location.pathname
    && /^G-[A-Z0-9]{10}$/u.test(id)) setupAnalytics();
