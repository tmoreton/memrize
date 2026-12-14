// A disposable rehearsal. Only the selected sample and the two fictional profiles live here.
const steps = [
  ['Choose a decision to save', 'Pick a callsign for Juniper studio. Claude Code will save it as a project note.', 'Save in Claude Code'],
  ['Start a fresh Codex chat', 'Claude Code saved your choice. Ask Codex to look it up in the same profile.', 'Ask Codex'],
  ['Check the receipt', 'Codex opened the Juniper note. Ask the same question in a second project with its own callsign.', 'Switch to Harbor'],
  ['Same question, different answer', 'Harbor studio has its own decision. Replace it and let Codex search again.', 'Replace with Silver Pine'],
  ['The new decision comes first', 'Switch between profiles to compare the answers. Harbor keeps the earlier decision in its history.'],
];

const dialog = document.getElementById('memory-demo');
if (dialog?.showModal) {
  const element = name => dialog.querySelector('#demo-' + name);
  const trigger = document.getElementById('try-demo');
  const title = element('title');
  const next = element('next');
  const reset = element('reset');
  const picker = element('pick');
  const progress = dialog.querySelectorAll('.demo-progress span');
  let step, profile, notes;

  function start() {
    step = 0;
    notes = { Harbor: { current: 'Ivory Harbor' } };
    profile = 'Juniper';
    picker.querySelector('input').checked = true;
    render();
  }

  function showAnswer() {
    const note = notes[profile];
    element('juniper').setAttribute('aria-pressed', profile === 'Juniper');
    element('harbor').setAttribute('aria-pressed', profile === 'Harbor');
    element('speaker').textContent = 'Codex  ·  ' + profile + ' studio';
    element('answer').textContent = note.current;
    element('history').hidden = !note.previous;
    if (note.previous) element('history').querySelector('s').textContent = note.previous;
    element('receipt').textContent = '✓ Simulated receipt · Codex opened ' + profile + ' studio’s ' +
      (note.previous ? 'replacement note.' : 'callsign note.');
  }

  function render() {
    const [heading, instruction, action] = steps[step];
    title.textContent = heading;
    element('instruction').textContent = instruction;
    progress.forEach((bar, index) => bar.classList.toggle('filled', index <= step));
    reset.hidden = step === 0;
    picker.hidden = step !== 0;
    element('chat').hidden = step === 0;
    element('switch').hidden = !!action;
    next.hidden = !action;
    next.textContent = action ?? '';
    element('connect').hidden = !!action;
    element('benchmark').hidden = !!action;
    if (step === 0) {
      element('speaker').textContent = 'Claude Code  ·  Juniper studio';
    } else if (step === 1) {
      element('speaker').textContent = 'Codex  ·  Juniper studio';
      element('answer').textContent = 'Ready to search Juniper studio';
      element('history').hidden = true;
      element('receipt').textContent = '✓ Claude Code saved ' + notes.Juniper.current + ' in Juniper studio.';
    } else {
      showAnswer();
    }
    if (dialog.open) title.focus();
  }

  next.addEventListener('click', () => {
    if (step === 0) notes.Juniper = { current: picker.querySelector('input:checked').value };
    if (step === 2) profile = 'Harbor';
    if (step === 3) notes.Harbor = { current: 'Silver Pine', previous: notes.Harbor.current };
    step++;
    render();
  });
  for (const name of ['Juniper', 'Harbor']) {
    element(name.toLowerCase()).addEventListener('click', () => {
      profile = name;
      showAnswer();
    });
  }
  reset.addEventListener('click', start);
  element('close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (location.hash === '#demo') history.replaceState(history.state, '', location.pathname + location.search);
    if (document.activeElement === document.body) trigger.focus({ preventScroll: true });
  });
  function openDemo() {
    if (dialog.open) return;
    start();
    // WebKit can leave focus on the page after a tap. Set the native return target.
    trigger.focus({ preventScroll: true });
    dialog.showModal();
    title.focus();
  }
  trigger.href = '#demo';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-controls', dialog.id);
  trigger.firstChild.textContent = 'Try the 30-second demo ';
  trigger.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openDemo();
  });
  window.addEventListener('hashchange', () => {
    if (location.hash === '#demo') openDemo();
    else if (dialog.open) dialog.close();
  });
  if (location.hash === '#demo') openDemo();
}
