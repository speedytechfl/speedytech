// The theme switch: the header button, the Night / Day / Auto picker, and keeping every one of them
// (and every open tab) in step.
import { KEY, CHOICES, CHROME, choice, resolve, opposite } from '../lib/theme.js';

const LABEL = { night: 'Night', day: 'Day', auto: 'Auto' };
const read = () => { try { return choice(localStorage.getItem(KEY)); } catch { return choice(null); } };
let picked = read(), light = null; // light: the media query for a light device, once the page is running

/** The three-way picker. `labelledby` is the id of the words that name it. */
export const themePicker = (labelledby) => `<span class="seg" role="group" aria-labelledby="${labelledby}">${CHOICES.map((c) => `<button type="button" data-theme-pick="${c}" class="${c === picked ? 'on' : ''}" aria-pressed="${c === picked}">${LABEL[c]}</button>`).join('')}</span>`;

function apply() {
  const root = document.documentElement;
  const active = resolve(picked, light.matches);
  if (root.dataset.theme !== active) {
    // Colours that normally ease on hover would drift over one by one: hold them still for this change.
    root.classList.add('theme-swap');
    root.dataset.theme = active;
    void root.offsetWidth;
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-swap')));
  }
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', CHROME[active]);
  const b = document.getElementById('themeBtn'), say = `Switch to ${LABEL[opposite(active)]} theme`;
  if (b) { b.setAttribute('aria-label', say); b.dataset.tip = say; }
  for (const x of document.querySelectorAll('[data-theme-pick]')) { const on = x.dataset.themePick === picked; x.classList.toggle('on', on); x.setAttribute('aria-pressed', String(on)); }
}
function pick(next) {
  picked = choice(next);
  try { localStorage.setItem(KEY, picked); } catch { /* private mode: it holds until the page closes */ }
  apply();
}

export function startTheme() {
  light = window.matchMedia('(prefers-color-scheme: light)');
  const seg = document.getElementById('footThemeSeg');
  if (seg) seg.outerHTML = themePicker('footTheme');
  document.getElementById('themeBtn')?.addEventListener('click', () => pick(opposite(resolve(picked, light.matches))));
  document.addEventListener('click', (e) => { const b = e.target.closest?.('[data-theme-pick]'); if (b) pick(b.dataset.themePick); });
  light.addEventListener('change', apply); // Auto: the device flipped while the page is open
  window.addEventListener('storage', (e) => { if (e.key === KEY || e.key === null) { picked = read(); apply(); } });
  apply();
}
