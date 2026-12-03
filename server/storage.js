'use strict';

// Var konton och chattar sparas.
// - Som filer i DATA_DIR (standard, lokalt).
// - I en Upstash Redis-databas om UPSTASH_REDIS_REST_URL och UPSTASH_REDIS_REST_TOKEN är satta.
//   Behövs online, eftersom Render tömmer disken varje gång servern startar om.
// Ingen av dem behöver några paket: filer via fs, Upstash via fetch.

const fs = require('fs');
const path = require('path');

class FileStore {
  constructor(dir) {
    this.dir = dir;
    this.description = 'filer i ' + dir;
  }

  async load(name) {
    try {
      const text = await fs.promises.readFile(path.join(this.dir, name), 'utf8');
      return text.trim() ? JSON.parse(text) : null;
    } catch (err) {
      if (err.code === 'ENOENT') return null; // ingen fil än
      throw err;
    }
  }

  async save(name, data) {
    const file = path.join(this.dir, name);
    const tmp = file + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(data));
    await fs.promises.rename(tmp, file);
  }
}

class RedisStore {
  constructor(url, token) {
    this.url = url.replace(/\/$/, '');
    this.token = token;
    this.description = 'Upstash Redis';
  }

  key(name) {
    return 'syncup:' + name.replace(/\.json$/, '');
  }

  // Upstash tar emot ett Redis-kommando som en JSON-lista, t.ex. ["GET", "nyckel"]
  async command(args) {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(10000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) throw new Error(body.error || 'Databasen svarade ' + res.status);
    return body.result;
  }

  async load(name) {
    const text = await this.command(['GET', this.key(name)]);
    return text ? JSON.parse(text) : null;
  }

  async save(name, data) {
    const text = JSON.stringify(data);
    // Upstash gratis tar emot högst 1 MB per anrop
    if (text.length > 900 * 1024) console.error(`Varning: ${name} är ${Math.round(text.length / 1024)} kB, nära gränsen på 1 MB.`);
    await this.command(['SET', this.key(name), text]);
  }
}

function createStore({ dir, redisUrl, redisToken }) {
  if (redisUrl && redisToken) return new RedisStore(redisUrl, redisToken);
  return new FileStore(dir);
}

// Sparar en sak (t.ex. alla konton) en stund efter en ändring, så att många ändringar i rad
// bara blir en skrivning. Bara en skrivning åt gången. flush() väntar tills allt är sparat.
// Misslyckas en skrivning (t.ex. filen är låst eller databasen svarar inte) försöker den igen om en stund.
const RETRY_MS = 3000;

class Saver {
  constructor(store, name, getData, delayMs = 0) {
    this.store = store;
    this.name = name;
    this.getData = getData;
    this.delayMs = delayMs;
    this.timer = null;
    this.dirty = false;
    this.writing = null;
  }

  load() {
    return this.store.load(this.name);
  }

  save() {
    this.dirty = true;
    if (this.timer || this.writing) return; // skrivs ändå snart
    this.timer = setTimeout(() => this.flush(), this.delayMs);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.writing && this.dirty) this.writing = this.writeLoop();
    return this.writing || Promise.resolve();
  }

  async writeLoop() {
    while (this.dirty) {
      this.dirty = false;
      try {
        await this.store.save(this.name, this.getData());
      } catch (err) {
        console.error(`Kunde inte spara ${this.name}, försöker igen: ${err.message}`);
        this.dirty = true;
        this.writing = null;
        if (!this.timer) this.timer = setTimeout(() => this.flush(), RETRY_MS);
        return;
      }
    }
    this.writing = null;
  }
}

module.exports = { createStore, Saver, FileStore, RedisStore };
