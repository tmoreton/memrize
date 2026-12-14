import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { promptControl } from '../public/setup.js';

const source = await readFile(new URL('../public/analytics.js', import.meta.url), 'utf8');
const id = 'G-0123456789';
const canonical = 'https://memrize.ai/guides';
const handoff = '/guides/share-memory-claude-code-codex#start-in-your-agent';
const storageKey = 'memrize.public.analytics.v1';

function visit({ url = canonical, stored, navigator = {}, blocked = false, referrer = '' } = {}) {
  const scripts = [];
  const cookies = [];
  const window = new EventTarget();
  const document = new EventTarget();
  const elements = {};
  for (const name of ['allow', 'decline', 'choice', 'settings', 'handoff-demo']) {
    elements[name] = Object.assign(new EventTarget(), { hidden: true, focus() {} });
  }
  const localStorage = {
    getItem(key) {
      if (blocked) throw new Error('Storage is disabled');
      assert.equal(key, storageKey);
      return stored;
    },
    setItem(key, value) {
      if (blocked) throw new Error('Storage is disabled');
      assert.equal(key, storageKey);
      stored = value;
    },
  };
  Object.assign(document, {
    referrer,
    querySelector: selector => selector === 'script[data-measurement-id]' ? { dataset: { measurementId: id } } : { href: canonical },
    getElementById: key => elements[key.replace('analytics-', '')],
    createElement(type) { assert.equal(type, 'script'); return {}; },
    head: { append: element => scripts.push(element) },
  });
  Object.defineProperty(document, 'cookie', { set: cookie => cookies.push(cookie) });
  runInNewContext(source, { document, location: new URL(url), window, navigator, localStorage, URL, URLSearchParams });
  return {
    window, elements, scripts, cookies, localStorage,
    click: name => elements[name].dispatchEvent(new Event('click')),
    copied: () => document.dispatchEvent(new Event('prompt-copied')),
    link(path) {
      document.closest = selector => selector === 'a[href]' ? new URL(path, canonical) : null;
      document.dispatchEvent(new Event('click'));
    },
    commands: () => Array.from(window.dataLayer ?? [], command => Array.from(command)),
  };
}

test('no Google request before consent, on decline, or on an unrecognized page or expired choice', () => {
  const page = visit();
  assert.equal(page.elements.choice.hidden, false);
  page.copied();
  page.link('/signup');
  page.link(handoff);
  assert.deepEqual(page.commands(), []);
  assert.deepEqual(page.scripts, []);
  assert.deepEqual(page.cookies, []);
  page.click('decline');
  page.link(handoff);
  assert.deepEqual(page.commands(), []);
  assert.equal(page.elements.choice.hidden, true);
  assert.equal(page.scripts.length, 0);
  assert.equal(visit({ stored: page.localStorage.getItem(storageKey) }).elements.choice.hidden, true);
  const stored = JSON.stringify({ expires: Date.now() + 60000, allow: true });
  for (const options of [
    { navigator: { globalPrivacyControl: true } }, { navigator: { doNotTrack: '1' } },
    { url: 'http://localhost:4317/guides' }, { url: 'https://memrize.ai/app' },
    { stored: 'invalid' }, { stored: JSON.stringify({ expires: 1, allow: true }) },
  ]) {
    const other = visit({ stored, ...options });
    other.link(handoff);
    assert.equal(other.scripts.length, 0);
    assert.deepEqual(other.commands(), []);
  }
});

test('MCP discovery and the first demo play count only with consent and without URL details', () => {
  const page = visit();
  const play = () => page.elements['handoff-demo'].dispatchEvent(new Event('playing'));
  play();
  page.link('/integrations/mcp');
  assert.deepEqual(page.commands(), []);
  page.click('allow');
  page.link('https://other.test/integrations/mcp');
  page.link('/integrations/mcp?secret=hidden#private');
  play();
  play();
  assert.deepEqual(page.commands().filter(([type]) => type === 'event'), [
    ['event', 'mcp_guide_click'], ['event', 'handoff_demo_play'],
  ]);
});

test('only the exact ChatGPT source is normalized after consent', () => {
  const page = visit({ url: canonical + '?utm_source=chatgpt.com&utm_medium=chatgpt.com&utm_campaign=chatgpt.com' });
  assert.deepEqual(page.commands(), []);
  page.click('allow');
  const details = page.commands().find(([type]) => type === 'config')[2];
  assert.equal(details.campaign_source, 'chatgpt');
  assert.equal(details.campaign_medium, undefined);
  assert.equal(details.campaign_name, undefined);
  assert.equal(details.page_referrer, '');
  for (const value of ['chatgpt.com.example', 'ChatGPT.com', 'other.example']) {
    const other = visit({ stored: page.localStorage.getItem(storageKey), url: canonical + '?utm_source=' + value });
    assert.equal(other.commands().find(([type]) => type === 'config')[2].campaign_source, undefined);
  }
});

test('handoff clicks count only the same-site starter link and send no URL or fragment', () => {
  const page = visit();
  page.click('allow');
  for (const link of ['https://elsewhere.example' + handoff, '/guides#start-in-your-agent',
    '/guides/share-memory-claude-code-codex', '/guides/share-memory-claude-code-codex#verified-handoff',
    '/guides/share-memory-claude-code-codex?source=other#start-in-your-agent']) page.link(link);
  assert.ok(!page.commands().some(([type]) => type === 'event'));
  page.link(handoff);
  assert.deepEqual(page.commands().filter(([type]) => type === 'event'), [['event', 'handoff_click']]);
});

test('one page view per opted-in visit, clean attribution, and only known public actions', () => {
  const page = visit({
    url: canonical + '?email=test@example.com&code=secret&utm_source=docs&utm_medium=referral&utm_campaign=demo@example.com#secret',
    referrer: 'https://www.google.com/search?q=secret',
  });
  page.click('allow');
  page.click('settings');
  page.click('allow');
  assert.deepEqual(page.scripts.map(tag => tag.src), ['https://www.googletagmanager.com/gtag/js?id=' + id]);
  const config = page.commands().filter(([type]) => type === 'config');
  assert.equal(config.length, 1);
  assert.equal(config[0][1], id);
  const details = config[0][2];
  assert.equal(details.page_location, canonical);
  assert.equal(details.page_referrer, 'https://www.google.com/');
  assert.equal(details.campaign_source, 'docs');
  assert.equal(details.campaign_medium, 'referral');
  assert.equal(details.campaign_name, undefined);
  assert.equal(details.allow_google_signals, false);
  assert.equal(details.allow_ad_personalization_signals, false);
  for (const field of ['ad_storage', 'ad_user_data', 'ad_personalization']) assert.equal(page.commands()[0][2][field], 'denied');
  for (const link of ['/signup?email=secret', '/login', '/app', '/chatgpt', '/download/memeriz.zip',
    'https://github.com/tmoreton/memrize#readme', 'https://elsewhere.example/signup']) page.link(link);
  page.copied();
  assert.deepEqual(page.commands().filter(([type]) => type === 'event'), [
    ['event', 'signup_click'], ['event', 'chatgpt_setup_click'], ['event', 'source_download_click'],
    ['event', 'github_click'], ['event', 'setup_prompt_copy'],
  ]);
  assert.doesNotMatch(JSON.stringify(page.commands()), /secret|example\.com|email=/u);
  const next = visit({ stored: page.localStorage.getItem(storageKey), referrer: 'https://memrize.ai/app?code=secret' });
  assert.equal(next.scripts.length, 1);
  assert.equal(next.elements.choice.hidden, true);
  assert.doesNotMatch(JSON.stringify(next.commands()), /secret|\/app/u);
});

test('withdrawing consent stops events and expires only the GA cookies across open tabs', () => {
  const page = visit();
  page.click('allow');
  const second = visit({ stored: page.localStorage.getItem(storageKey) });
  page.click('settings');
  assert.equal(page.elements.choice.hidden, false);
  page.click('decline');
  second.localStorage.setItem(storageKey, page.localStorage.getItem(storageKey));
  second.window.dispatchEvent(Object.assign(new Event('storage'), { key: storageKey }));
  for (const tab of [page, second]) {
    tab.link('/signup');
    tab.link(handoff);
    tab.copied();
    assert.equal(tab.window['ga-disable-' + id], true);
    assert.equal(tab.commands().at(-1)[2].analytics_storage, 'denied');
    assert.deepEqual(tab.cookies.map(cookie => cookie.split('=')[0]), ['_ga', '_ga_0123456789']);
    assert.ok(tab.cookies.every(cookie => cookie.includes('Max-Age=0')));
    assert.ok(!tab.commands().some(([type]) => type === 'event'));
  }
});

test('storage denial does not break the page or grant consent', () => {
  const page = visit({ blocked: true });
  assert.equal(page.scripts.length, 0);
  page.click('allow');
  assert.equal(page.scripts.length, 1);
  page.click('settings');
  page.click('decline');
  assert.equal(page.window['ga-disable-' + id], true);
});

test('the setup control reports a successful copy without including the prompt text', async t => {
  const elements = {};
  let permitted = false;
  const document = {
    createElement(name) {
      const element = Object.assign(new EventTarget(), { append() {}, setAttribute() {}, focus() {}, select() {} });
      elements[name] = element;
      return element;
    },
  };
  const navigator = { clipboard: { async writeText() { if (!permitted) throw new Error('Clipboard blocked'); } } };
  for (const [key, value] of Object.entries({ document, navigator })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  promptControl('Example text to copy');
  const copies = [];
  elements.button.addEventListener('prompt-copied', event => copies.push(event));
  elements.button.dispatchEvent(new Event('click'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(copies.length, 0);
  assert.equal(elements.details.open, true);
  permitted = true;
  elements.button.dispatchEvent(new Event('click'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(copies.length, 1);
  assert.equal(copies[0].bubbles, true);
  assert.equal(copies[0].detail, undefined);
});
