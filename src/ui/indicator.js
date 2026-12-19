// The small always-on-top notice shown on a desk while someone is connected to it.

import { hydrateIcons } from './lib/icons.js';

const perch = window.perch;
hydrateIcons();

perch.on('indicator:update', (sessions) => {
  const names = sessions.map((s) => s.name);
  const who = names.length === 1 ? names[0] + ' is connected' : names.length + ' devices are connected';
  const canControl = sessions.some((s) => s.control);
  document.getElementById('who').textContent = who;
  document.getElementById('what').textContent = canControl ? 'They can see and control this screen' : 'They can see this screen';
  document.getElementById('end').textContent = names.length === 1 ? 'End session' : 'End all';
});

document.getElementById('end').addEventListener('click', () => perch.invoke('sessions:endAll'));
