'use strict';

// Sparade chattar för inloggade: privata chattar och grupper. Sparas som conversations.json (se storage.js).
// Den som skapar en grupp är dess ägare och kan ta bort andra. Lämnar ägaren tar nästa person över.

const { Saver } = require('./storage');

const MAX_MESSAGES = 300;        // per chatt, de äldsta tas bort
const MAX_MEMBERS = 20;
const MAX_CHATS_PER_USER = 50;
const MAX_TITLE = 30;
const SAVE_DELAY_MS = 500;

const key = (name) => String(name).toLowerCase();

class Conversations {
  constructor(store) {
    this.nextId = 1;
    this.chats = new Map(); // id -> chatt
    this.saver = new Saver(store, 'conversations.json', () => ({ nextId: this.nextId, chats: [...this.chats.values()] }), SAVE_DELAY_MS);
  }

  async load() {
    const saved = (await this.saver.load()) || {};
    this.nextId = saved.nextId || 1;
    for (const chat of saved.chats || []) this.chats.set(chat.id, chat);
  }

  get count() {
    return this.chats.size;
  }

  get(id) {
    return this.chats.get(String(id)) || null;
  }

  isMember(chat, name) {
    return chat.members.some((m) => key(m) === key(name));
  }

  forUser(name) {
    return [...this.chats.values()].filter((c) => this.isMember(c, name));
  }

  // Två personer har bara en privat chatt. Finns den redan returneras den.
  findDirect(a, b) {
    for (const chat of this.chats.values()) {
      if (chat.group) continue;
      if (this.isMember(chat, a) && this.isMember(chat, b)) return chat;
    }
    return null;
  }

  // members ska vara riktiga kontonamn, creator inräknad. Returnerar { chat } eller { error }.
  create(creator, members, title) {
    const unique = [...new Map(members.map((m) => [key(m), m])).values()];
    if (unique.length < 2) return { error: 'Välj minst en person att chatta med.' };
    if (unique.length > MAX_MEMBERS) return { error: `En grupp kan ha högst ${MAX_MEMBERS} personer.` };
    const group = unique.length > 2 || !!title;

    if (!group) {
      const existing = this.findDirect(unique[0], unique[1]);
      if (existing) return { chat: existing };
    }
    const full = unique.find((m) => this.forUser(m).length >= MAX_CHATS_PER_USER);
    if (full) {
      return {
        error: key(full) === key(creator)
          ? `Du kan vara med i högst ${MAX_CHATS_PER_USER} chattar.`
          : `${full} är med i för många chattar.`,
      };
    }

    const chat = {
      id: 'c' + this.nextId++,
      group,
      title: group ? String(title || '').trim().slice(0, MAX_TITLE) || 'Grupp' : '',
      members: unique,
      createdBy: creator,
      created: Date.now(),
      nextMessageId: 1,
      messages: [],
      read: {}, // namn i gemener -> senast lästa meddelande-id
    };
    this.chats.set(chat.id, chat);
    this.save();
    return { chat };
  }

  // sender null = systemmeddelande, t.ex. "X gick med"
  addMessage(chat, sender, text) {
    const message = { id: chat.nextMessageId++, sender, text, t: Date.now() };
    chat.messages.push(message);
    if (chat.messages.length > MAX_MESSAGES) chat.messages.shift();
    if (sender) chat.read[key(sender)] = message.id;
    this.save();
    return message;
  }

  markRead(chat, name) {
    const last = chat.nextMessageId - 1;
    if (chat.read[key(name)] === last) return;
    chat.read[key(name)] = last;
    this.save();
  }

  unread(chat, name) {
    const seen = chat.read[key(name)] || 0;
    return chat.messages.filter((m) => m.id > seen && m.sender && key(m.sender) !== key(name)).length;
  }

  addMember(chat, name) {
    if (!chat.group) return 'Man kan bara lägga till folk i grupper.';
    if (this.isMember(chat, name)) return `${name} är redan med.`;
    if (chat.members.length >= MAX_MEMBERS) return `En grupp kan ha högst ${MAX_MEMBERS} personer.`;
    if (this.forUser(name).length >= MAX_CHATS_PER_USER) return `${name} är med i för många chattar.`;
    chat.members.push(name);
    chat.read[key(name)] = chat.nextMessageId - 1; // gamla meddelanden räknas inte som olästa
    this.save();
    return null;
  }

  removeMember(chat, name) {
    chat.members = chat.members.filter((m) => key(m) !== key(name));
    delete chat.read[key(name)];
    if (!chat.members.length) this.chats.delete(chat.id);
    else if (key(chat.createdBy) === key(name)) chat.createdBy = chat.members[0];
    this.save();
  }

  isOwner(chat, name) {
    return key(chat.createdBy) === key(name);
  }

  // Returnerar det nya namnet, eller { error }
  rename(chat, title) {
    if (!chat.group) return { error: 'Bara grupper har namn.' };
    const clean = String(title || '').trim().slice(0, MAX_TITLE);
    if (!clean) return { error: 'Skriv ett namn på gruppen.' };
    chat.title = clean;
    this.save();
    return { title: clean };
  }

  // Vad en användare ser i sin lista
  summary(chat, name) {
    const last = [...chat.messages].reverse().find((m) => m.sender) || chat.messages[chat.messages.length - 1];
    return {
      id: chat.id,
      group: chat.group,
      title: this.titleFor(chat, name),
      members: chat.members,
      owner: chat.group ? chat.createdBy : '',
      unread: this.unread(chat, name),
      last: last ? { sender: last.sender || '', text: last.text, t: last.t } : null,
      updated: last ? last.t : chat.created,
    };
  }

  titleFor(chat, name) {
    if (chat.group) return chat.title;
    return chat.members.find((m) => key(m) !== key(name)) || name;
  }

  // Sparar en stund senare så att många meddelanden i rad bara ger en skrivning
  save() {
    this.saver.save();
  }

  flush() {
    return this.saver.flush();
  }
}

module.exports = { Conversations, MAX_MEMBERS, MAX_TITLE };
