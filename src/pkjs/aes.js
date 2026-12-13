/**
 * AES-128-CBC + PKCS#7 + base64, enough of it to encrypt a Sigen Cloud password.
 *
 * The mySigen web app sends `password` as base64(AES-128-CBC(pkcs7(password))) with a
 * fixed key and IV of "sigensigensigenp". PebbleKit JS has no Web Crypto and no
 * guaranteed `btoa`, so both live here. Encryption only — nothing here decrypts.
 *
 * Written with plain arrays and integer ops so it behaves the same in JavaScriptCore
 * (iOS), JSC on the Pebble desktop app, and Node (where the unit test runs).
 *
 * Reference value: encryptPassword('hunter2') === 'XMyyQmcAaoySfwGOwwCWIg=='
 */

var KEY = 'sigensigensigenp';
var IV = 'sigensigensigenp';

// --- GF(2^8) and the S-box ---------------------------------------------------

function xtime(a) {
  a <<= 1;
  if (a & 0x100) a ^= 0x11b;
  return a & 0xff;
}

function gmul(a, b) {
  var p = 0;
  for (var i = 0; i < 8; i++) {
    if (b & 1) p ^= a;
    var hi = a & 0x80;
    a = (a << 1) & 0xff;
    if (hi) a ^= 0x1b;
    b >>= 1;
  }
  return p;
}

function ginv(a) {
  if (a === 0) return 0;
  for (var i = 1; i < 256; i++) {
    if (gmul(a, i) === 1) return i;
  }
  return 0;
}

function rotl8(x, n) {
  return ((x << n) | (x >> (8 - n))) & 0xff;
}

var SBOX = (function () {
  var box = [];
  for (var a = 0; a < 256; a++) {
    var x = ginv(a);
    // affine transform: x ^ rotl1 ^ rotl2 ^ rotl3 ^ rotl4 ^ 0x63
    box[a] = (x ^ rotl8(x, 1) ^ rotl8(x, 2) ^ rotl8(x, 3) ^ rotl8(x, 4) ^ 0x63) & 0xff;
  }
  return box;
})();

// --- key schedule (AES-128: 4-word key, 10 rounds) ---------------------------

function expandKey(key) {
  var w = [];
  var i;
  for (i = 0; i < 4; i++) {
    w.push([key.charCodeAt(i * 4) & 0xff, key.charCodeAt(i * 4 + 1) & 0xff, key.charCodeAt(i * 4 + 2) & 0xff, key.charCodeAt(i * 4 + 3) & 0xff]);
  }
  var rcon = 1;
  for (i = 4; i < 44; i++) {
    var t = w[i - 1].slice(0);
    if (i % 4 === 0) {
      t = [SBOX[t[1]] ^ rcon, SBOX[t[2]], SBOX[t[3]], SBOX[t[0]]];
      rcon = xtime(rcon);
    }
    var prev = w[i - 4];
    w.push([prev[0] ^ t[0], prev[1] ^ t[1], prev[2] ^ t[2], prev[3] ^ t[3]]);
  }
  var flat = [];
  for (i = 0; i < 44; i++) {
    flat.push(w[i][0], w[i][1], w[i][2], w[i][3]);
  }
  return flat;
}

// --- block operations (flat state, index = row + 4*column) -------------------

function addRoundKey(s, rk, offset) {
  for (var i = 0; i < 16; i++) s[i] ^= rk[offset + i];
}

function subBytes(s) {
  for (var i = 0; i < 16; i++) s[i] = SBOX[s[i]];
}

function shiftRows(s) {
  var out = s.slice(0);
  for (var r = 0; r < 4; r++) {
    for (var c = 0; c < 4; c++) {
      out[r + 4 * c] = s[r + 4 * ((c + r) % 4)];
    }
  }
  for (var i = 0; i < 16; i++) s[i] = out[i];
}

function mixColumns(s) {
  for (var c = 0; c < 4; c++) {
    var i = 4 * c;
    var a0 = s[i];
    var a1 = s[i + 1];
    var a2 = s[i + 2];
    var a3 = s[i + 3];
    s[i] = gmul(a0, 2) ^ gmul(a1, 3) ^ a2 ^ a3;
    s[i + 1] = a0 ^ gmul(a1, 2) ^ gmul(a2, 3) ^ a3;
    s[i + 2] = a0 ^ a1 ^ gmul(a2, 2) ^ gmul(a3, 3);
    s[i + 3] = gmul(a0, 3) ^ a1 ^ a2 ^ gmul(a3, 2);
  }
}

function encryptBlock(rk, block) {
  var s = block.slice(0);
  addRoundKey(s, rk, 0);
  for (var round = 1; round < 10; round++) {
    subBytes(s);
    shiftRows(s);
    mixColumns(s);
    addRoundKey(s, rk, round * 16);
  }
  subBytes(s);
  shiftRows(s);
  addRoundKey(s, rk, 160);
  return s;
}

// --- CBC + padding + base64 -------------------------------------------------

function pkcs7(bytes) {
  var pad = 16 - (bytes.length % 16);
  for (var i = 0; i < pad; i++) bytes.push(pad);
  return bytes;
}

var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64(bytes) {
  var out = '';
  var i;
  for (i = 0; i < bytes.length; i += 3) {
    var b0 = bytes[i];
    var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    var b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64.charAt(b0 >> 2);
    out += B64.charAt(((b0 & 3) << 4) | (b1 >> 4));
    out += i + 1 < bytes.length ? B64.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=';
    out += i + 2 < bytes.length ? B64.charAt(b2 & 63) : '=';
  }
  return out;
}

function utf8Bytes(str) {
  var bytes = [];
  for (var i = 0; i < str.length; i++) {
    var code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0xd800 || code >= 0xe000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      // surrogate pair
      i++;
      var next = str.charCodeAt(i);
      var cp = 0x10000 + ((code & 0x3ff) << 10) + (next & 0x3ff);
      bytes.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return bytes;
}

/**
 * Encrypt a password the way the Sigen Cloud login expects.
 * @param {string} password plaintext
 * @returns {string} base64 ciphertext
 */
function encryptPassword(password) {
  var rk = expandKey(KEY);
  var bytes = pkcs7(utf8Bytes(password));
  var prev = utf8Bytes(IV);
  var out = [];

  for (var offset = 0; offset < bytes.length; offset += 16) {
    var block = [];
    for (var i = 0; i < 16; i++) block.push(bytes[offset + i] ^ prev[i]);
    var enc = encryptBlock(rk, block);
    for (var j = 0; j < 16; j++) out.push(enc[j]);
    prev = enc;
  }
  return base64(out);
}

module.exports = {
  encryptPassword: encryptPassword
};
