import { promptControl } from './setup.js';
import { drawMemoryNetwork } from './memory-network.js';

const fallback = document.getElementById('cloud-prompt-fallback');
const controls = promptControl(document.getElementById('cloud-setup-prompt').value.trim());
const actions = fallback.parentElement;
fallback.replaceWith(controls.querySelector('button'));
controls.querySelector('textarea').id = 'cloud-setup-prompt';
actions.after(controls);

const examples = document.getElementById('recall-examples');
const panels = [...examples.querySelectorAll('.scenario')];
const tablist = document.createElement('div');
tablist.className = 'scenario-tabs';
tablist.setAttribute('role', 'tablist');
tablist.setAttribute('aria-label', 'Memory examples');

const tabs = panels.map((panel, index) => {
  const tab = document.createElement('button');
  tab.type = 'button';
  tab.id = 'tab-' + panel.id;
  tab.textContent = panel.dataset.tab;
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-controls', panel.id);
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', tab.id);
  panel.tabIndex = 0;
  tab.addEventListener('click', () => selectExample(index));
  tab.addEventListener('keydown', event => {
    let next;
    switch (event.key) {
      case 'ArrowRight': next = (index + 1) % tabs.length; break;
      case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    selectExample(next);
    tabs[next].focus();
  });
  return tab;
});

function selectExample(selected) {
  panels.forEach((panel, index) => {
    const active = index === selected;
    panel.hidden = !active;
    tabs[index].tabIndex = active ? 0 : -1;
    tabs[index].setAttribute('aria-selected', String(active));
  });
}
tablist.append(...tabs);
examples.prepend(tablist);
selectExample(0);

drawMemoryNetwork(document.getElementById('memory-network'), document.getElementById('network-motion'));
