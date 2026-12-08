import { localInstallPrompt, promptControl } from './setup.js';

const download = document.getElementById('local-download');
document.getElementById('local-prompt').append(promptControl(localInstallPrompt(download.href), {
  label: 'Copy local setup prompt',
}));
