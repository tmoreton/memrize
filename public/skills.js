import { skillFromText, skillFromFolder, encodeSkillText, decodeSkillFile } from './skill-bundle.js';
import { $, activeDialog, dateLong, downloadJSON } from './ui.js';

export function skillTools({ app, tools, refreshList, resetFilters }) {
  const { api, currentProfile, dialog, element, input, field, select, button, copyField, notice, downloadFile } = tools;
  function skillEditor(profileId, update) {
    const mode = select('skillMode', [['write', 'Write instructions'], ['folder', 'Upload a folder']]);
    const name = input('skillName', '', { maxlength: '64', pattern: '[a-z0-9]+(-[a-z0-9]+)*', placeholder: 'e.g. release-check' });
    const description = input('skillDescription', '', { maxlength: '1024', placeholder: 'When should the agent use this skill?' });
    const instructions = element('textarea', { name: 'instructions', required: '', placeholder: 'What steps should the agent follow?' });
    const folder = element('input', { type: 'file', webkitdirectory: '', multiple: '', required: '' });
    const modeField = field('Create skill', mode);
    const writeFields = [field('Skill name', name), field('Description', description), field('Instructions', instructions)];
    const folderField = field('Skill folder containing SKILL.md', folder);
    mode.addEventListener('change', update);
    return {
      controls: () => [modeField, ...(mode.value === 'folder' ? [folderField] : writeFields)],
      focus: () => (mode.value === 'folder' ? folder : name).focus(),
      async publish() {
        const bundle = mode.value === 'folder' ? await skillFromFolder(folder.files)
          : skillFromText(name.value, description.value, instructions.value);
        return publishSkill(profileId, bundle);
      },
    };
  }

  async function publishSkill(profileId, bundle) {
    const saved = await api(`/profiles/${profileId}/skills`, 'POST', bundle);
    if (app.page === 'memories' && app.profileId === profileId) {
      resetFilters('Skill');
      await refreshList();
      notice(`Published ${saved.name} · ${saved.version.slice(0, 8)}.`);
    }
  }

  async function loadSkill(versions, pin) {
    const profile = currentProfile();
    dialog({ title: pin.name, description: 'Loading skill…' });
    const source = activeDialog;
    const current = () => activeDialog === source && $('#dialog').open && app.profileId === profile.id && app.page === 'memories';
    try {
      const bundle = await api(`/profiles/${profile.id}/skills/${pin.name}/${pin.version}`);
      if (!current()) return;
      const sortedFiles = bundle.files.toSorted((a, b) => a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path.localeCompare(b.path));
      const filePicker = select('file', sortedFiles.map(f => [f.path, f.path]));
      const preview = element('div', { class: 'skill-files' });
      const showFile = () => {
        const file = sortedFiles.find(f => f.path === filePicker.value);
        const { bytes, text } = decodeSkillFile(file);
        preview.replaceChildren(text === null ? element('p', { class: 'muted' }, `Binary file · ${bytes.length.toLocaleString()} bytes`)
          : element('pre', { class: 'skill-preview' }, text || '(empty file)'),
          button('Download file', () => downloadFile(file.path.split('/').at(-1), bytes, 'application/octet-stream')));
      };
      filePicker.addEventListener('change', showFile);
      showFile();
      const version = select('version', versions.map(v => [v.version, dateLong.format(v.updatedAt) + ' · ' + v.version.slice(0, 8)]), pin.version);
      version.addEventListener('change', () => void loadSkill(versions, versions.find(v => v.version === version.value)));
      dialog({ title: pin.name, description: profile.name + ' · Skill',
        controls: [field('Version', version), field('File', filePicker), preview],
        extra: [button('Edit instructions', () => {
          const md = sortedFiles.find(f => f.path === 'SKILL.md');
          const content = element('textarea', { required: '', name: 'markdown', spellcheck: 'false' });
          content.value = decodeSkillFile(md).text ?? '';
          dialog({ title: 'Edit ' + pin.name, description: 'Publish a version with updated SKILL.md instructions and the same supporting files.',
            controls: [field('SKILL.md', content)], action: 'Publish version', submit: async () => {
              const files = bundle.files.map(f => f.path === md.path ? { path: md.path, data: encodeSkillText(content.value) } : f);
              await publishSkill(profile.id, { name: pin.name, files });
            } });
        }), button('Install', () => showSkillInstall(profile, pin)),
        button('Download JSON', () => downloadJSON(pin.name + '-' + pin.version.slice(0, 8) + '.json', bundle))] });
    } catch (error) {
      if (current()) {
        dialog({ title: pin.name, description: error.message, extra: [button('Try again', () => loadSkill(versions, pin))] });
      }
    }
  }

  function showSkillInstall(profile, { name, version }) {
    const target = select('client', [['all', 'Installed coding agents'], ['codex', 'Codex'], ['claude', 'Claude Code'], ['strands', 'Strands']]);
    const command = element('div', {});
    const showCommand = () => {
      const args = target.value === 'strands' ? 'strands ./skills' : target.value;
      const line = `curl -fsS '${location.origin}/skill.py' | python3 -I - pull ${name} ${version} ${profile.id} ${args}`;
      command.replaceChildren(copyField('Run on the connected device', line, true, 'Copy install command'));
    };
    target.addEventListener('change', showCommand);
    showCommand();
    dialog({ title: 'Install ' + name, description: profile.name + ' · ' + version.slice(0, 8),
      controls: [field('Install for', target), command] });
  }

  return { skillEditor, loadSkill };
}
