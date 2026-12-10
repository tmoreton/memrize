import { localInstallPrompt, promptControl } from './setup.js';
import { drawMemoryNetwork } from './memory-network.js';

const download = document.getElementById('local-download');
document.getElementById('local-prompt').append(promptControl(localInstallPrompt(download.href), {
  label: 'Copy setup prompt',
}));
document.getElementById('local-instructions').hidden = false;
document.querySelector('.manual').open = false;

drawMemoryNetwork(document.getElementById('memory-network'));
