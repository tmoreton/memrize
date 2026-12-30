import { $, activeDialog, button, copyField, dialog, downloadJSON, element, field, input, select } from './ui.js';

// The installed provider accepts only the two canonical Memrize endpoints.
const origin = 'https://memrize.ai';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const slug = /^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/u;
const valid = name => typeof name === 'string' && slug.test(name) && !['default', 'conformance'].includes(name);
const guide = () => element('a', { href: '/integrations/mcp#kiro-crew', class: 'onboarding-link', target: '_blank', rel: 'noopener' }, 'Installation guide ↗');
const note = (...content) => element('p', { class: 'muted' }, ...content);
const filename = connection => 'memrize-' + connection.id + '.json';

export function crewAvailable(app) {
  return app.remote && globalThis.location?.origin === origin;
}

// Only validated identifiers reach the shell. Never interpolate a profile name, path or credential.
export function bindingCommand({ id, profileId }, { member, store }) {
  if (![id, profileId].every(v => typeof v === 'string' && uuid.test(v)) || !valid(member) || !valid(store)) {
    throw new Error('Use the exact member ID and store name. Use lowercase letters, digits and internal hyphens. Default and conformance stores are reserved.');
  }
  return [
    '(',
    '  set -e',
    '  APP_DIR="${KIROCREW_HOME:-$HOME/.kiro/crew}/apps/memrize"',
    '  FILE="$HOME/Downloads/' + filename({ id }) + '"',
    '  chmod 600 "$FILE"',
    '  python3 -BI "$APP_DIR/bindings.py" add --member ' + member + ' --store ' + store + ' --profile-id ' + profileId + ' --connection "$FILE"',
    '  python3 -BI "$APP_DIR/bindings.py" check',
    ')',
  ].join('\n');
}

export function crewSetup({ app, api, openConnections, startMemoryTest, notice }) {
  function connect() {
    if (!crewAvailable(app)) return;
    const profile = select('profileId', app.profiles.map(p => [p.id, p.name]), app.profileId);
    dialog({ title: 'Connect Kiro Crew',
      description: 'One private Crew member can look up notes in one profile. Saving, file access and automatic capture stay off.',
      controls: [
        element('a', { href: '/download/memrize-kiro-crew.zip', download: '', class: 'button secondary' }, 'Download provider ZIP'),
        note('Unzip the file and install the memrize folder in Crew’s Library on macOS or Linux. Leave it disabled while you set up.', guide()),
        field('Profile to share', profile),
        note('Use a private, named store. Shared Crew is unsupported. With your approval in Crew, up to 200 characters of each query can go to Memrize.'),
        note('Access renews on use and expires after 30 days of inactivity. Revoke it anytime in Agent connections.'),
      ],
      action: 'Create read-only connection',
      submit: async ({ profileId }) => {
        const current = activeDialog;
        if (!crewAvailable(app) || !app.profiles.some(p => p.id === profileId)) throw new Error('Choose an available profile.');
        const { connection, setup, key } = await api('/remote-connections', 'POST', {
          profileId, client: 'kiro', authentication: 'client_credentials', permission: 'read', autoSave: false, label: 'Kiro Crew',
        });
        if (current !== activeDialog || !$('#dialog').open) {
          notice('Kiro Crew setup closed before the file was saved. Revoke the unused connection in Agent connections.', true);
          return;
        }
        if (connection?.profileId !== profileId || connection.client !== 'kiro' || connection.authentication !== 'client_credentials'
          || connection.permission !== 'read' || connection.autoSave || connection.managedCapture || !uuid.test(connection.id)
          || setup?.url !== origin + '/mcp' || setup.tokenEndpoint !== origin + '/oauth/token' || !key) {
          throw new Error('Connection details changed. Revoke the unused connection and try again.');
        }
        link(connection, { url: setup.url, tokenEndpoint: setup.tokenEndpoint, credential: key });
        openConnections();
      } });
  }

  function link(connection, file) {
    const profile = app.profiles.find(p => p.id === connection.profileId);
    if (!profile || !crewAvailable(app)) return;
    const fields = { maxlength: 80, spellcheck: 'false', autocomplete: 'off', autocapitalize: 'none' };
    let saved = !file;
    const save = button('Save private connection file', () => {
      downloadJSON(filename(connection), file);
      saved = true;
      save.textContent = 'Save file again';
      $('#dialog-submit').disabled = false;
    }, 'primary');
    dialog({ title: 'Link your Crew member',
      description: profile.name + ' · Read-only access · Connection ending in ' + connection.id.slice(-8),
      controls: [
        ...(file ? [note('Save this one-time file to Downloads on the Crew host. It contains a secret. Keep it out of chats and repositories.'), save]
          : [note('Use the private file you saved earlier. If you lost it, revoke this connection and start again. ', guide())]),
        field('Member ID', input('member', '', { ...fields, placeholder: 'atlas' })),
        field('Memory store', input('store', '', { ...fields, placeholder: 'atlas-store' })),
        note('Copy the member_id and memory_store values from Crew. Check that the member owns the store. Memrize uses these names only in your browser.'),
      ],
      action: 'Show setup command',
      submit: values => {
        if (!saved) throw new Error('Save your connection file first.');
        const command = bindingCommand(connection, values);
        dialog({ title: 'Finish in Kiro Crew',
          description: 'Run this in Terminal on the Crew host as the owner. Check the filename in Downloads first.',
          controls: [
            note('For a project or a custom Crew home, review the guide before running the command.', guide()),
            copyField('Link ' + values.member + ' to ' + profile.name, command, true, 'Copy command'),
            note('Enable Memrize in Crew’s Library, select Augment and approve remote access. Start a new chat with this member outside a project.'),
            note('Testing adds a sample note to ' + profile.name + ' if needed and checks whether this connection retrieves it.'),
          ],
          extra: [button('Back', () => link(connection)), button('Test memory', () => startMemoryTest(connection), 'primary')] });
      } });
    $('#dialog-submit').disabled = !saved;
  }

  return { connect, link };
}
