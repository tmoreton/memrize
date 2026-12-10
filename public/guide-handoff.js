import { promptControl } from './setup.js';

const prompt = document.getElementById('handoff-setup-prompt');
if (prompt) prompt.replaceWith(promptControl(prompt.textContent.trim(), { label: 'Copy prompt for my agent' }));
