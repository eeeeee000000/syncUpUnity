'use strict';

// Konton sparas som users.json (se storage.js). Lösenorden hashas med scrypt.

const crypto = require('crypto');
const { Saver } = require('./storage');

const NAME_RE = /^[A-Za-z0-9_åäöÅÄÖ]{3,16}$/;
const RESERVED_RE = /^(anonym|syncbot|admin)/i;

class Accounts {
  constructor(store) {
    this.users = new Map(); // namn i gemener -> konto
    this.saver = new Saver(store, 'users.json', () => Object.fromEntries(this.users));
  }

  async load() {
    const saved = (await this.saver.load()) || {};
    for (const [key, value] of Object.entries(saved)) this.users.set(key, value);
  }

  get count() {
    return this.users.size;
  }

  static validateName(name) {
    if (!NAME_RE.test(name)) return 'Användarnamn: 3–16 tecken, bara bokstäver, siffror och _.';
    if (RESERVED_RE.test(name)) return 'Det namnet är reserverat.';
    return null;
  }

  register(name, password) {
    const key = name.toLowerCase();
    if (this.users.has(key)) return 'Användarnamnet är upptaget.';
    const salt = crypto.randomBytes(16).toString('hex');
    this.users.set(key, { name, salt, hash: hash(password, salt), created: new Date().toISOString() });
    this.save();
    return null;
  }

  check(name, password) {
    const user = this.users.get(name.toLowerCase());
    if (!user) return null;
    const a = Buffer.from(hash(password, user.salt), 'hex');
    const b = Buffer.from(user.hash, 'hex');
    return crypto.timingSafeEqual(a, b) ? user : null;
  }

  // Kontonamnet som det skrevs vid registreringen, eller null om kontot inte finns
  find(name) {
    const user = this.users.get(String(name).toLowerCase());
    return user ? user.name : null;
  }

  setBanned(name, banned) {
    const user = this.users.get(String(name).toLowerCase());
    if (!user) return false;
    if (banned) user.banned = true;
    else delete user.banned;
    this.save();
    return true;
  }

  list() {
    return [...this.users.values()].map((u) => ({ name: u.name, created: u.created, banned: !!u.banned }));
  }

  save() {
    this.saver.save();
  }

  flush() {
    return this.saver.flush();
  }
}

function hash(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}

module.exports = { Accounts };
