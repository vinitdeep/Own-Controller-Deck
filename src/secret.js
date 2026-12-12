// The phone's lock-screen PIN, for "Unlock the phone automatically".
// Encrypted with Windows (DPAPI via Electron safeStorage: only this Windows user
// can read it) and kept in its own file, outside phonedeck-config.json, so it is
// never sent to phones, never in backups and never in the config the UI sees.
const fs = require('fs');
const path = require('path');
const { safeStorage } = require('electron');

let file = null;

function init(dir) { file = path.join(dir, 'phone-unlock.bin'); }

function has() { return !!file && fs.existsSync(file); }

function get() {
  if (!has()) return '';
  try { return safeStorage.decryptString(fs.readFileSync(file)); } catch { return ''; }
}

function set(pin) {
  if (!pin) { try { fs.unlinkSync(file); } catch {} return true; }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encryption is not available');
  fs.writeFileSync(file, safeStorage.encryptString(String(pin)));
  return true;
}

module.exports = { init, has, get, set };
