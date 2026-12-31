// Render directly with the installed Crew host. No external scripts or credentials.
import { createElement as h, useEffect, useState } from 'react';
import { useAppApi } from '@kirocrew/app-sdk';

const action = { background: '#18634e', color: 'white', padding: '10px 16px', borderRadius: 9, fontWeight: 600 };
const grid = { display: 'grid', gap: 14, minWidth: 0 };
const input = { color: 'inherit', background: 'transparent', borderRadius: 8, border: '1px solid #85958e',
  boxSizing: 'border-box', width: '100%', minWidth: 0, padding: '9px 12px' };
const field = (name, label, placeholder) => h('label', { style: { ...grid, gap: 6 } }, label,
  h('input', { name, placeholder, required: true, maxLength: 80, autoCapitalize: 'none', spellCheck: false,
    autoComplete: 'off', style: input }));
const note = text => h('p', { style: { fontSize: 14, lineHeight: 1.5, opacity: 0.85 } }, text);

export default function Setup() {
  const api = useAppApi();
  const [pair, setPair] = useState(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [choices, setChoices] = useState(null);
  const [revision, setRevision] = useState(0);
  function refresh() {
    setChoices(null);
    setPair(null);
    setRevision(value => value + 1);
  }
  useEffect(() => {
    let current = true;
    api.post('/apps/memrize/api/pair', { action: 'choices' }).then(({ result }) => {
      if (current) setChoices(result.state === 'choices' ? result.pairs : 'manual');
    }).catch(() => {
      if (current) {
        setChoices([]);
        setMessage('Open this page as the Crew owner and try again.');
      }
    });
    return () => { current = false; };
  }, [revision]);
  const manual = choices === 'manual';
  async function send(event) {
    event.preventDefault();
    if (busy || !choices?.length) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    if (!pair && !manual) Object.assign(fields, choices[fields.index]);
    if (!pair && ![fields.member, fields.store].every(value => /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/.test(value)
      && !['default', 'conformance'].includes(value))) {
      return setMessage('Use a private member and named store. Check the lowercase IDs in Crew.');
    }
    setBusy(true);
    setMessage('');
    try {
      const { result } = await api.post('/apps/memrize/api/pair', pair
        ? { action: 'finish', id: pair.id } : { action: 'start', member: fields.member, store: fields.store, detected: !manual });
      if (result.state === 'ready' && result.url.startsWith('https://memrize.ai/connect#crew=')) {
        setPair({ ...result, member: fields.member, store: fields.store });
      } else if (result.state === 'linked') setPair({ ...pair, state: 'linked' });
      else if (result.state === 'waiting') setMessage('Approve the matching code in Memrize first, then try again.');
      else if (result.state === 'duplicate') setMessage('This member or store already has a binding. Use a separate private member and store.');
      else if (result.state === 'changed') { refresh(); setMessage('The private store changed. Check ownership and start again.'); }
      else { refresh(); setMessage('The request expired. Start pairing again.'); }
    } catch {
      setMessage('Use an owner session in Crew. Check the IDs and choose an unused profile. File setup is also available in Memrize.');
    } finally { setBusy(false); }
  }
  const linked = pair?.state === 'linked';
  return h('section', { style: { padding: 22, flex: 1, minWidth: 0, overflowY: 'auto' } },
    h('form', { onSubmit: send, style: { ...grid, maxWidth: 460, margin: '24px auto', overflowWrap: 'anywhere' } },
      h('h1', { style: { fontWeight: 650, fontSize: 24 } }, linked ? 'Profile linked' : 'Connect Memrize'),
      !pair ? h('div', { style: grid },
        note('Read memories from one profile alongside Crew memory. Choose a private member and the named store it owns. Shared Crew and project chats are excluded.'),
        choices === null ? note('Checking private stores…') : manual
          ? h('div', { style: grid }, field('member', 'Member ID', 'atlas'), field('store', 'Memory store', 'atlas-store'))
          : choices.length ? h('label', { style: { ...grid, gap: 6 } }, 'Private member and store',
            h('select', { name: 'index', style: input, required: true, defaultValue: choices.length === 1 ? '0' : '' },
              choices.length > 1 && h('option', { value: '', disabled: true }, 'Choose a member'),
              ...choices.map(({ member, store }, index) => h('option', { key: member, value: index }, member + ' · ' + store))))
            : note('No unused private stores found. Check that your member owns a named store that inherits the memory provider.'),
        note('These names stay on your Crew computer. Saving, file access and chat imports stay off.'))
        : h('div', { style: grid }, h('strong', null, pair.member + ' · ' + pair.store),
          linked ? note('Select Augment and approve remote access in Crew. Start a new chat outside a project and try memory_recall.')
            : h('div', { style: grid },
              note('Open Memrize as the profile owner and approve only this code within 15 minutes.'),
              h('strong', { style: { fontSize: 22, letterSpacing: 2 } }, pair.code),
              h('a', { href: pair.url, rel: 'noopener noreferrer', target: '_blank', style: { textDecoration: 'underline' } }, 'Open Memrize to approve ↗'),
              h('input', { 'aria-label': 'Approval link', readOnly: true, value: pair.url, style: input, onFocus: e => e.target.select() }),
              note('After approval, finish here to retrieve your connection from memrize.ai.'))),
      !pair && choices?.length === 0 && h('button', { type: 'button', onClick: refresh, style: action }, 'Check again'),
      !linked && !!choices?.length && h('button', { type: 'submit', disabled: busy, style: action }, busy ? 'Working…' : pair ? 'Finish pairing' : 'Pair'),
      pair && h('button', { type: 'button', disabled: busy, onClick: () => { refresh(); setMessage(''); } },
        linked ? 'Link another member' : 'Start over'),
      h('div', { role: 'status' }, message)));
}
