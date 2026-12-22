// Night, Day or Auto. The rules only, no DOM: views/theme.js applies them to the page, and the
// inline script in index.html repeats resolve() so the right theme is set before the first paint.

/** Where the choice is kept: on the device, not on the account. Plain text, one of CHOICES. */
export const KEY = 'sspTheme';
export const CHOICES = ['night', 'day', 'auto'];
export const DEFAULT = 'night';
/** The colour of the phone's status bar and the installed app's frame: the header's own black in each theme. */
export const CHROME = { night: '#000000', day: '#0e1115' };

/** A stored value as a choice. Anything missing or unknown is Night, the look of the brand. */
export const choice = (stored) => (CHOICES.includes(stored) ? stored : DEFAULT);
/** The theme on screen: the choice itself, or with Auto whatever the device asks for. */
export const resolve = (stored, deviceLight) => { const c = choice(stored); return c === 'auto' ? (deviceLight ? 'day' : 'night') : c; };
/** What one tap on the header button picks: the opposite of what is on screen. */
export const opposite = (active) => (active === 'day' ? 'night' : 'day');
