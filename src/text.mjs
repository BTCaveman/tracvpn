// Text that comes from someone else (an exit's error message, a saved name) is cleaned before it reaches a terminal
// or an agent: no control characters (terminal escape sequences, carriage returns that overwrite a line, bidi
// overrides), bounded length.

// C0 and C1 controls, DEL, and Unicode format characters used to disguise text (bidi overrides, zero-width marks).
const UNSAFE = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g;

/** A single line of untrusted text, safe to print: controls removed, at most `max` characters. */
export function clean(value, max = 200) {
  if (typeof value !== 'string') return '';
  const s = value.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
