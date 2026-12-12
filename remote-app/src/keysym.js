'use strict';

/**
 * Maps browser KeyboardEvent.key to X11/RFB KeySyms.
 */
const SPECIAL_KEYS = {
  Backspace: 0xff08,
  Tab: 0xff09,
  Enter: 0xff0d,
  Escape: 0xff1b,
  Insert: 0xff63,
  Delete: 0xffff,
  Home: 0xff50,
  End: 0xff57,
  PageUp: 0xff55,
  PageDown: 0xff56,
  ArrowLeft: 0xff51,
  ArrowUp: 0xff52,
  ArrowRight: 0xff53,
  ArrowDown: 0xff54,
  Shift: 0xffe1,
  Control: 0xffe3,
  Alt: 0xffe9,
  Meta: 0xffeb,
  CapsLock: 0xffe5,
  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
};

function keyEventToKeySym(e) {
  if (SPECIAL_KEYS[e.key] !== undefined) {
    return SPECIAL_KEYS[e.key];
  }
  if (e.key && e.key.length === 1) {
    const code = e.key.charCodeAt(0);
    if (code >= 0x20 && code <= 0x7e) {
      return code;
    }
    if (code >= 0xa0 && code <= 0xff) {
      return code;
    }
    return 0x01000000 | code;
  }
  return null;
}

window.keyEventToKeySym = keyEventToKeySym;
