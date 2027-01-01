/**
 * US-layout key definitions for Input.dispatchKeyEvent.
 */

const SPECIAL_KEYS = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, modifier: 8 },
  Control: { key: 'Control', code: 'ControlLeft', keyCode: 17, modifier: 2 },
  Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, modifier: 1 },
  Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, modifier: 4 },
  CapsLock: { key: 'CapsLock', code: 'CapsLock', keyCode: 20 },
};
for (let i = 1; i <= 12; i++) {
  SPECIAL_KEYS[`F${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i };
}

// Printable punctuation: char -> [code, keyCode]
const PUNCTUATION = {
  '`': ['Backquote', 192],
  '~': ['Backquote', 192],
  '-': ['Minus', 189],
  _: ['Minus', 189],
  '=': ['Equal', 187],
  '+': ['Equal', 187],
  '[': ['BracketLeft', 219],
  '{': ['BracketLeft', 219],
  ']': ['BracketRight', 221],
  '}': ['BracketRight', 221],
  '\\': ['Backslash', 220],
  '|': ['Backslash', 220],
  ';': ['Semicolon', 186],
  ':': ['Semicolon', 186],
  "'": ['Quote', 222],
  '"': ['Quote', 222],
  ',': ['Comma', 188],
  '<': ['Comma', 188],
  '.': ['Period', 190],
  '>': ['Period', 190],
  '/': ['Slash', 191],
  '?': ['Slash', 191],
  '!': ['Digit1', 49],
  '@': ['Digit2', 50],
  '#': ['Digit3', 51],
  $: ['Digit4', 52],
  '%': ['Digit5', 53],
  '^': ['Digit6', 54],
  '&': ['Digit7', 55],
  '*': ['Digit8', 56],
  '(': ['Digit9', 57],
  ')': ['Digit0', 48],
};

export const MODIFIER_BITS = { Alt: 1, Control: 2, ControlOrMeta: process.platform === 'darwin' ? 4 : 2, Meta: 4, Shift: 8 };

export function modifierMask(modifiers = []) {
  let mask = 0;
  for (const m of modifiers || []) mask |= MODIFIER_BITS[m] || 0;
  return mask;
}

/** Describe a single key press. Supports "Control+A" style combinations. */
export function describeKey(input) {
  const parts = String(input).split('+');
  let key = parts.pop();
  if (key === '' && input.endsWith('+')) key = '+'; // "Control++"
  const modifiers = parts;
  let mask = 0;
  for (const m of modifiers) mask |= MODIFIER_BITS[m] || 0;

  if (SPECIAL_KEYS[key]) {
    const def = SPECIAL_KEYS[key];
    return {
      ...def,
      modifiers: mask | (def.modifier || 0),
      text: mask & ~(def.modifier || 0) ? undefined : def.text,
    };
  }
  if (key.length === 1) {
    const ch = key;
    let def;
    if (/[a-z]/i.test(ch)) {
      const upper = ch.toUpperCase();
      def = { key: ch, code: `Key${upper}`, keyCode: upper.charCodeAt(0) };
      if (/[A-Z]/.test(ch) && !(mask & 8)) {
        // Uppercase letters behave as Shift + letter.
        mask |= 8;
      }
    } else if (/[0-9]/.test(ch)) {
      def = { key: ch, code: `Digit${ch}`, keyCode: ch.charCodeAt(0) };
    } else if (PUNCTUATION[ch]) {
      const [code, keyCode] = PUNCTUATION[ch];
      def = { key: ch, code, keyCode };
    } else {
      // Non-latin / emoji: no physical key mapping; insert via insertText.
      return { key: ch, code: '', keyCode: 0, text: ch, modifiers: mask, unicodeOnly: true };
    }
    return { ...def, text: ch, modifiers: mask };
  }
  // Unknown multi-char key: treat as text insertion.
  return { key, code: '', keyCode: 0, text: input, modifiers: mask, unicodeOnly: true };
}

export function modifierFlagFor(mask) {
  return {
    alt: Boolean(mask & 1),
    ctrl: Boolean(mask & 2),
    meta: Boolean(mask & 4),
    shift: Boolean(mask & 8),
  };
}
