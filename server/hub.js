'use strict';

// Håller koll på alla som är anslutna, matchar ihop folk och skickar meddelanden.
//
// Meddelanden (JSON):
//   klient -> server: anon, register, login, find, next, leave, bot, chat, typing, icebreaker, react, report,
//                     topic_join, topic_leave,
//                     conv_list, conv_open, conv_create, conv_send, conv_read, conv_add, conv_leave,
//                     conv_rename, conv_remove
//   server -> klient: welcome, auth_ok, auth_error, searching, matched, chat, typing, reaction,
//                     icebreaker, partner_left, info, announce, kicked, online,
//                     topics, topic_joined, topic_presence,
//                     convs, conv_history, conv_msg, conv_error
//
// Ämnesrum: ett öppet rum per intresse. chat, typing, react, icebreaker och report fungerar där som i
// en vanlig chatt, så Unity kan använda samma chattskärm.
// conv_*: sparade chattar och grupper, bara för inloggade. typing med chat-fältet satt gäller en sparad chatt.
// Bara gruppens ägare (den som skapade den) kan ta bort andra, alla kan byta namn och lägga till.

const crypto = require('crypto');
const { Accounts } = require('./accounts');
const { INTERESTS, ICEBREAKERS, REACTIONS } = require('./content');
const { RateLimiter } = require('./security');
const bot = require('./bot');

const MAX_TEXT = 300;
const HISTORY_LIMIT = 30;          // sparas för rapporter
const TOPIC_HISTORY_LIMIT = 50;    // visas för den som går in i ett ämnesrum
const MAX_TOPIC_MEMBERS = 100;
const REMATCH_AVOID_MS = 8000;     // matcha inte direkt med samma person igen
const FLOOD_WINDOW_MS = 5000;
const FLOOD_MAX = 12;
const TYPING_MIN_GAP_MS = 400;
const ICEBREAKER_COOLDOWN_MS = 4000;
const REPORT_COOLDOWN_MS = 10000;
const MAX_INTERESTS = 5;
const MAX_FAILED_LOGINS = 5;       // per anslutning
const IP_FAILED_LOGINS = 10;       // per IP och kvart
const IP_REGISTRATIONS = 5;        // per IP och timme

function createHub({ accounts, conversations, filterText, reports, interestWaitMs = 5000, botSpeed = 1, log = console.log }) {
  const clients = new Set();
  const onlineAccounts = new Set();
  const queues = { anon: [], account: [] };
  const rooms = new Set();
  const topics = new Map(INTERESTS.map((id) => [id, newRoom({ topic: id, mode: 'topic', members: [], names: [] })]));
  let topicsChanged = false;
  const stats = { startedAt: Date.now(), matches: 0, messages: 0, reports: 0 };
  const failedLoginsByIp = new RateLimiter(IP_FAILED_LOGINS, 15 * 60 * 1000);
  const registrationsByIp = new RateLimiter(IP_REGISTRATIONS, 60 * 60 * 1000);

  const send = (ws, obj) => {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  };
  const info = (ws, text) => send(ws, { type: 'info', text });

  function broadcastOnline() {
    for (const c of clients) send(c, { type: 'online', online: clients.size });
  }

  function newState() {
    return {
      name: null,
      mode: null, // 'anon' eller 'account'
      interests: [],
      partner: null,
      room: null,
      topic: null, // ämnesrummet man är i
      lastRoom: null, // så att man kan rapportera efter att samtalet slutat
      lastPartner: null,
      avoidUntil: 0,
      queued: false,
      queuedAt: 0,
      connectedAt: Date.now(),
      msgTimes: [],
      lastWarn: 0,
      lastReport: 0,
      lastTyping: 0,
      lastConvTyping: 0,
      failedLogins: 0,
    };
  }

  function anonName() {
    const taken = new Set([...clients].map((c) => c.s.name));
    let name;
    do {
      name = 'Anonym#' + (1000 + crypto.randomInt(9000));
    } while (taken.has(name));
    return name;
  }

  function findClient(name) {
    const key = String(name).toLowerCase();
    for (const c of clients) if (c.s.name.toLowerCase() === key) return c;
    return null;
  }

  function parseInterests(list) {
    if (!Array.isArray(list)) return [];
    const valid = list.filter((i) => INTERESTS.includes(i));
    return [...new Set(valid)].slice(0, MAX_INTERESTS);
  }

  // Matchning

  const avoids = (a, b, now) => a.s.lastPartner === b && now < a.s.avoidUntil;
  const shared = (a, b) => a.s.interests.filter((i) => b.s.interests.includes(i));

  // Har båda valt intressen måste de ha något gemensamt, tills någon av dem väntat för länge
  function canPair(a, b, now) {
    if (avoids(a, b, now) || avoids(b, a, now)) return false;
    if (!a.s.interests.length || !b.s.interests.length) return true;
    if (shared(a, b).length) return true;
    return now - a.s.queuedAt >= interestWaitMs || now - b.s.queuedAt >= interestWaitMs;
  }

  function dequeue(ws) {
    const q = queues[ws.s.mode];
    const i = q.indexOf(ws);
    if (i >= 0) q.splice(i, 1);
    ws.s.queued = false;
  }

  function enqueue(ws) {
    const s = ws.s;
    if (s.room) return;
    if (!s.queued) {
      queues[s.mode].push(ws);
      s.queued = true;
      s.queuedAt = Date.now();
    }
    send(ws, { type: 'searching' });
    tryMatch(s.mode);
  }

  // Den som väntat längst får den i kön som har flest gemensamma intressen
  function tryMatch(mode) {
    const q = queues[mode];
    const now = Date.now();
    for (let i = 0; i < q.length; i++) {
      let best = -1;
      let bestScore = -1;
      for (let j = i + 1; j < q.length; j++) {
        if (!canPair(q[i], q[j], now)) continue;
        const score = shared(q[i], q[j]).length;
        if (score > bestScore) {
          best = j;
          bestScore = score;
        }
      }
      if (best >= 0) {
        const a = q[i];
        const b = q[best];
        q.splice(best, 1);
        q.splice(i, 1);
        a.s.queued = b.s.queued = false;
        startRoom(a, b);
        return tryMatch(mode);
      }
    }
  }

  function newRoom(fields) {
    return {
      topic: null,
      history: [],
      startedAt: Date.now(),
      withBot: false,
      lastIcebreakerAt: 0,
      lastQuestion: null,
      nextMessageId: 1,
      reactions: new Map(), // meddelande-id -> Map(namn -> tecken)
      ...fields,
    };
  }

  function startRoom(a, b) {
    const room = newRoom({
      mode: a.s.mode,
      members: [a, b],
      names: [a.s.name, b.s.name],
      withBot: !!(a.isBot || b.isBot),
    });
    rooms.add(room);
    stats.matches++;
    a.s.room = b.s.room = room;
    a.s.lastRoom = b.s.lastRoom = room;
    a.s.partner = b;
    b.s.partner = a;
    log(`match (${room.mode}): ${a.s.name} <-> ${b.s.name}`);
    const common = shared(a, b);
    send(a, { type: 'matched', partner: b.s.name, common, bot: !!b.isBot });
    send(b, { type: 'matched', partner: a.s.name, common, bot: !!a.isBot });
  }

  function leaveRoom(ws) {
    const s = ws.s;
    const room = s.room;
    const p = s.partner;
    if (!room) return;
    rooms.delete(room);
    s.room = null;
    s.partner = null;
    if (p) {
      p.s.room = null;
      p.s.partner = null;
      s.lastPartner = p;
      p.s.lastPartner = ws;
      s.avoidUntil = p.s.avoidUntil = Date.now() + REMATCH_AVOID_MS;
      if (p.isBot) stopBot(p);
      else send(p, { type: 'partner_left' });
    }
  }

  // Ämnesrummen finns kvar hela tiden, så gamla meddelanden och deras reaktioner tas bort
  function addHistory(room, entry) {
    room.history.push(entry);
    while (room.history.length > (room.topic ? TOPIC_HISTORY_LIMIT : HISTORY_LIMIT)) {
      const old = room.history.shift();
      if (old.id) room.reactions.delete(old.id);
    }
  }

  function deliverChat(room, from, text) {
    const id = room.nextMessageId++;
    addHistory(room, { t: Date.now(), from: from.s.name, text, id });
    stats.messages++;
    const out = { type: 'chat', id, sender: from.s.name, text };
    for (const member of room.members) send(member, out);
  }

  // Samma tecken en gång till tar bort reaktionen
  function handleReact(ws, m) {
    const room = ws.s.room || ws.s.topic;
    const id = Number(m.id);
    if (!room || !Number.isInteger(id) || id < 1 || id >= room.nextMessageId) return;
    const emoji = String(m.text || '');
    if (!REACTIONS.includes(emoji)) return;

    if (!room.reactions.has(id)) room.reactions.set(id, new Map());
    const onMessage = room.reactions.get(id);
    const removed = onMessage.get(ws.s.name) === emoji;
    if (removed) onMessage.delete(ws.s.name);
    else onMessage.set(ws.s.name, emoji);

    const out = { type: 'reaction', id, sender: ws.s.name, text: removed ? '' : emoji };
    for (const member of room.members) send(member, out);
  }

  // syncBot är en låtsas-anslutning som får samma meddelanden som en vanlig klient

  function createBot(mode) {
    const botWs = { isBot: true, readyState: 1, s: newState(), lastAnswer: null, timers: new Set() };
    botWs.s.name = bot.BOT_NAME;
    botWs.s.mode = mode;
    botWs.send = (json) => onBotReceive(botWs, JSON.parse(json));
    return botWs;
  }

  function onBotReceive(botWs, m) {
    if (!botWs.s.room) return;
    if (m.type === 'matched') {
      botSay(botWs, bot.GREETING, 500 * botSpeed);
    } else if (m.type === 'chat' && m.sender !== botWs.s.name) {
      botWs.lastAnswer = bot.botReply(m.text, botWs.lastAnswer);
      botSay(botWs, botWs.lastAnswer);
    } else if (m.type === 'icebreaker') {
      botSay(botWs, bot.botIcebreakerReply());
    }
  }

  function botSay(botWs, text, delay = bot.typingDelay(text, botSpeed)) {
    const room = botWs.s.room;
    send(botWs.s.partner, { type: 'typing', on: true });
    const timer = setTimeout(() => {
      botWs.timers.delete(timer);
      if (botWs.s.room === room) deliverChat(room, botWs, text);
    }, delay);
    botWs.timers.add(timer);
  }

  function stopBot(botWs) {
    for (const t of botWs.timers) clearTimeout(t);
    botWs.timers.clear();
    botWs.readyState = 3;
  }

  function startBotChat(ws) {
    if (ws.s.room) return info(ws, 'Du chattar redan med någon.');
    leaveTopic(ws);
    dequeue(ws);
    startRoom(ws, createBot(ws.s.mode));
  }

  // Ämnesrum

  function topicCounts() {
    return [...topics.values()].map((r) => ({ id: r.topic, count: r.members.length }));
  }

  // Till alla andra i rummet
  function sendPresence(room, ws, on) {
    const out = { type: 'topic_presence', topic: room.topic, count: room.members.length, name: ws.s.name, on };
    for (const member of room.members) if (member !== ws) send(member, out);
  }

  function joinTopic(ws, id) {
    const room = topics.get(String(id));
    if (!room) return info(ws, 'Det ämnesrummet finns inte.');
    if (ws.s.topic === room) return;
    if (room.members.length >= MAX_TOPIC_MEMBERS) return info(ws, 'Rummet är fullt just nu. Testa ett annat!');

    // Man är på ett ställe i taget
    dequeue(ws);
    leaveRoom(ws);
    leaveTopic(ws);

    room.members.push(ws);
    ws.s.topic = room;
    ws.s.lastRoom = room;
    topicsChanged = true;

    const history = room.history.filter((h) => h.id).map((h) => ({ id: h.id, sender: h.from, text: h.text }));
    send(ws, {
      type: 'topic_joined',
      topic: room.topic,
      count: room.members.length,
      members: room.members.map((m) => m.s.name),
      history,
    });
    // Reaktionerna på gamla meddelanden skickas som vanliga reaktioner
    for (const h of history) {
      const onMessage = room.reactions.get(h.id);
      if (!onMessage) continue;
      for (const [sender, text] of onMessage) send(ws, { type: 'reaction', id: h.id, sender, text });
    }
    sendPresence(room, ws, true);
  }

  function leaveTopic(ws) {
    const room = ws.s.topic;
    if (!room) return;
    room.members = room.members.filter((m) => m !== ws);
    ws.s.topic = null;
    topicsChanged = true;
    sendPresence(room, ws, false);
  }

  // Alla får veta hur många som är i varje rum, högst en gång per sekund
  function broadcastTopics() {
    if (!topicsChanged) return;
    topicsChanged = false;
    const out = { type: 'topics', topics: topicCounts() };
    for (const c of clients) send(c, out);
  }

  // Sparade chattar och grupper (bara konton)

  const convError = (ws, error) => send(ws, { type: 'conv_error', error });

  function accountSocket(name) {
    if (!onlineAccounts.has(String(name).toLowerCase())) return null;
    return findClient(name);
  }

  function sendConvList(ws) {
    const list = conversations
      .forUser(ws.s.name)
      .map((c) => conversations.summary(c, ws.s.name))
      .sort((a, b) => b.updated - a.updated);
    send(ws, { type: 'convs', list });
  }

  function sendConvListToMembers(chat) {
    for (const name of chat.members) {
      const ws = accountSocket(name);
      if (ws) sendConvList(ws);
    }
  }

  function memberChat(ws, id) {
    const chat = conversations.get(id);
    if (!chat || !conversations.isMember(chat, ws.s.name)) {
      convError(ws, 'Chatten finns inte.');
      return null;
    }
    return chat;
  }

  function openConv(ws, chat) {
    conversations.markRead(chat, ws.s.name);
    send(ws, {
      type: 'conv_history',
      chat: chat.id,
      group: chat.group,
      title: conversations.titleFor(chat, ws.s.name),
      members: chat.members,
      owner: chat.group ? chat.createdBy : '',
      messages: chat.messages,
    });
  }

  function postToConv(chat, sender, text) {
    const message = conversations.addMessage(chat, sender, text);
    const out = { type: 'conv_msg', chat: chat.id, ...message };
    for (const name of chat.members) send(accountSocket(name), out);
    if (sender) stats.messages++;
    return message;
  }

  function handleConvCreate(ws, m) {
    const names = Array.isArray(m.members) ? m.members.map((n) => String(n).trim()).filter(Boolean) : [];
    const members = [ws.s.name];
    for (const name of names.slice(0, 25)) {
      const found = accounts.find(name);
      if (!found) return convError(ws, `Hittade ingen som heter ${name}.`);
      members.push(found);
    }
    const title = m.title ? filterText(String(m.title).slice(0, 60)) : '';
    const { chat, error } = conversations.create(ws.s.name, members, title);
    if (error) return convError(ws, error);
    if (chat.group && !chat.messages.length) {
      postToConv(chat, null, `${ws.s.name} skapade gruppen ${chat.title}.`);
    }
    sendConvListToMembers(chat);
    openConv(ws, chat);
  }

  function handleConvSend(ws, m) {
    const chat = memberChat(ws, m.chat);
    if (!chat) return;
    const original = String(m.text || '').slice(0, MAX_TEXT).trim();
    if (!original) return;
    const text = filterText(original);
    if (!text) return;
    postToConv(chat, ws.s.name, text);
  }

  function handleConvAdd(ws, m) {
    const chat = memberChat(ws, m.chat);
    if (!chat) return;
    const name = accounts.find(String(m.name || '').trim());
    if (!name) return convError(ws, 'Hittade ingen med det namnet.');
    const error = conversations.addMember(chat, name);
    if (error) return convError(ws, error);
    postToConv(chat, null, `${ws.s.name} lade till ${name}.`);
    sendConvListToMembers(chat);
  }

  function handleConvLeave(ws, m) {
    const chat = memberChat(ws, m.chat);
    if (!chat) return;
    if (!chat.group) return convError(ws, 'Man kan bara lämna grupper.');
    conversations.removeMember(chat, ws.s.name);
    if (chat.members.length) {
      postToConv(chat, null, `${ws.s.name} lämnade gruppen.`);
      sendConvListToMembers(chat);
    }
    sendConvList(ws);
  }

  function handleConvRename(ws, m) {
    const chat = memberChat(ws, m.chat);
    if (!chat) return;
    const { title, error } = conversations.rename(chat, filterText(String(m.title || '').slice(0, 60)));
    if (error) return convError(ws, error);
    postToConv(chat, null, `${ws.s.name} döpte om gruppen till ${title}.`);
    sendConvListToMembers(chat);
  }

  function handleConvRemove(ws, m) {
    const chat = memberChat(ws, m.chat);
    if (!chat) return;
    if (!chat.group) return convError(ws, 'Man kan bara ta bort folk från grupper.');
    if (!conversations.isOwner(chat, ws.s.name)) return convError(ws, 'Bara den som skapade gruppen kan ta bort folk.');
    const name = chat.members.find((n) => n.toLowerCase() === String(m.name || '').trim().toLowerCase());
    if (!name) return convError(ws, 'Den personen är inte med i gruppen.');
    if (name === ws.s.name) return convError(ws, 'Tryck på Lämna gruppen för att gå ur själv.');
    conversations.removeMember(chat, name);
    postToConv(chat, null, `${ws.s.name} tog bort ${name}.`);
    sendConvListToMembers(chat);
    const removed = accountSocket(name);
    if (removed) sendConvList(removed); // chatten försvinner ur listan
  }

  // "skriver..." i en sparad chatt går till de andra som är med och online
  // Går till upp till 19 andra, så även "slutat skriva" har en spärr
  function handleConvTyping(ws, m, on, now) {
    if (ws.s.mode !== 'account') return;
    if (now - ws.s.lastConvTyping < TYPING_MIN_GAP_MS / 2) return;
    ws.s.lastConvTyping = now;
    const chat = conversations.get(m.chat);
    if (!chat || !conversations.isMember(chat, ws.s.name)) return;
    const out = { type: 'typing', on, sender: ws.s.name, chat: chat.id };
    for (const name of chat.members) if (name !== ws.s.name) send(accountSocket(name), out);
  }

  function handleConv(ws, m) {
    if (ws.s.mode !== 'account') return convError(ws, 'Logga in för att spara chattar.');
    switch (m.type) {
      case 'conv_list':
        return sendConvList(ws);
      case 'conv_open': {
        const chat = memberChat(ws, m.chat);
        return chat && openConv(ws, chat);
      }
      case 'conv_read': {
        const chat = memberChat(ws, m.chat);
        return chat && conversations.markRead(chat, ws.s.name);
      }
      case 'conv_create':
        return handleConvCreate(ws, m);
      case 'conv_send':
        return handleConvSend(ws, m);
      case 'conv_add':
        return handleConvAdd(ws, m);
      case 'conv_leave':
        return handleConvLeave(ws, m);
      case 'conv_rename':
        return handleConvRename(ws, m);
      case 'conv_remove':
        return handleConvRemove(ws, m);
    }
  }

  // Inloggning

  const authError = (ws, error) => send(ws, { type: 'auth_error', error });

  function join(ws, name, mode) {
    ws.s.name = name;
    ws.s.mode = mode;
    clients.add(ws);
    if (mode === 'account') onlineAccounts.add(name.toLowerCase());
    send(ws, { type: mode === 'anon' ? 'welcome' : 'auth_ok', name, mode });
    send(ws, { type: 'topics', topics: topicCounts() });
    if (mode === 'account') sendConvList(ws);
    broadcastOnline();
  }

  function handleAuth(ws, m) {
    if (m.type === 'anon') return join(ws, anonName(), 'anon');
    if (m.type !== 'register' && m.type !== 'login') return;

    let name = String(m.name || '').trim();
    const password = String(m.password || '');

    const nameError = Accounts.validateName(name);
    if (nameError) return authError(ws, nameError);

    const ip = ws.s.ip;
    if (m.type === 'register') {
      if (password.length < 6 || password.length > 64) {
        return authError(ws, 'Lösenordet måste vara 6–64 tecken.');
      }
      if (registrationsByIp.blocked(ip)) {
        return authError(ws, 'För många nya konton härifrån. Försök igen om en stund.');
      }
      const err = accounts.register(name, password);
      if (err) return authError(ws, err);
      registrationsByIp.hit(ip);
    } else {
      if (failedLoginsByIp.blocked(ip)) {
        return authError(ws, 'För många felaktiga inloggningar. Vänta en kvart och försök igen.');
      }
      const user = accounts.check(name, password);
      if (!user) {
        ws.s.failedLogins++;
        failedLoginsByIp.hit(ip);
        authError(ws, 'Fel användarnamn eller lösenord.');
        if (ws.s.failedLogins >= MAX_FAILED_LOGINS) ws.close();
        return;
      }
      if (user.banned) return authError(ws, 'Kontot är avstängt av admin.');
      name = user.name;
    }

    if (onlineAccounts.has(name.toLowerCase())) {
      return authError(ws, 'Kontot är redan inloggat på en annan enhet.');
    }
    join(ws, name, 'account');
  }

  // Meddelanden

  function allowMessage(ws, now) {
    const s = ws.s;
    s.msgTimes = s.msgTimes.filter((t) => now - t < FLOOD_WINDOW_MS);
    if (s.msgTimes.length >= FLOOD_MAX) {
      if (now - s.lastWarn > FLOOD_WINDOW_MS) {
        s.lastWarn = now;
        info(ws, 'Lugna ner dig, du skriver för snabbt.');
      }
      return false;
    }
    s.msgTimes.push(now);
    return true;
  }

  function handleChat(ws, m) {
    const s = ws.s;
    const room = s.partner && s.room ? s.room : s.topic;
    if (!room) return info(ws, 'Du har ingen att chatta med just nu.');
    const original = String(m.text || '').slice(0, MAX_TEXT).trim();
    if (!original) return;
    const text = filterText(original);
    if (!text) return;
    if (text !== original.replace(/\s+/g, ' ')) {
      info(ws, 'Delar av ditt meddelande doldes (grova ord eller kontaktuppgifter).');
    }
    deliverChat(room, ws, text);
  }

  function handleTyping(ws, m, now) {
    const s = ws.s;
    const on = !!m.on;
    if (m.chat) return handleConvTyping(ws, m, on, now);
    if (!s.partner && !s.topic) return;
    if (on && now - s.lastTyping < TYPING_MIN_GAP_MS) return;
    s.lastTyping = on ? now : 0;
    if (s.partner) return send(s.partner, { type: 'typing', on });
    const out = { type: 'typing', on, sender: s.name };
    for (const member of s.topic.members) if (member !== ws) send(member, out);
  }

  function handleIcebreaker(ws, now) {
    const room = ws.s.room || ws.s.topic;
    if (!room) return info(ws, 'Du har ingen att chatta med just nu.');
    if (now - room.lastIcebreakerAt < ICEBREAKER_COOLDOWN_MS) {
      return info(ws, 'Vänta lite innan nästa isbrytare.');
    }
    const options = ICEBREAKERS.filter((q) => q !== room.lastQuestion);
    const text = options[crypto.randomInt(options.length)];
    room.lastIcebreakerAt = now;
    room.lastQuestion = text;
    addHistory(room, { t: now, from: 'Isbrytare', text });
    const out = { type: 'icebreaker', sender: ws.s.name, text };
    for (const member of room.members) send(member, out);
  }

  function handleReport(ws, m, now) {
    const s = ws.s;
    const room = s.room || s.topic || s.lastRoom;
    if (!room) return info(ws, 'Det finns ingen att rapportera.');
    if (now - s.lastReport < REPORT_COOLDOWN_MS) return info(ws, 'Du har just rapporterat. Vänta några sekunder.');
    let reported;
    if (room.topic) {
      // I ett ämnesrum väljer man vem. Det måste vara någon som är eller har skrivit där.
      const target = String(m.target || '').toLowerCase();
      const known = [...room.members.map((c) => c.s.name), ...room.history.filter((h) => h.id).map((h) => h.from)];
      reported = known.find((n) => n.toLowerCase() === target && n !== s.name);
      if (!reported) return info(ws, 'Välj vem du vill rapportera.');
    } else {
      const idx = room.members.indexOf(ws);
      if (idx < 0) return;
      reported = room.names[1 - idx];
    }
    s.lastReport = now;
    const report = {
      reporter: s.name,
      reporterMode: s.mode,
      reported,
      reason: String(m.reason || '').slice(0, 200),
      history: room.history,
    };
    reports.write(report, (err) => {
      if (err) {
        log('Kunde inte skriva rapport: ' + err.message);
        return info(ws, 'Kunde inte spara rapporten.');
      }
      stats.reports++;
      log(`rapport: ${s.name} rapporterade ${reported}`);
      info(ws, 'Tack! Rapporten har sparats.');
    });
  }

  function onMessage(ws, raw) {
    let m;
    try {
      m = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!m || typeof m.type !== 'string') return;

    const s = ws.s;
    const now = Date.now();

    // typing har en egen spärr och räknas inte i flodskyddet
    if (m.type === 'typing') return s.name ? handleTyping(ws, m, now) : undefined;
    if (!allowMessage(ws, now)) return;
    if (!s.name) return handleAuth(ws, m);
    if (m.type.startsWith('conv_')) return handleConv(ws, m);

    switch (m.type) {
      case 'find':
        if (s.room) return info(ws, 'Du chattar redan med någon.');
        leaveTopic(ws);
        s.interests = parseInterests(m.interests);
        return enqueue(ws);
      case 'next':
        leaveTopic(ws);
        leaveRoom(ws);
        return enqueue(ws);
      case 'leave':
        dequeue(ws);
        leaveRoom(ws);
        return leaveTopic(ws);
      case 'topic_join':
        return joinTopic(ws, m.topic);
      case 'topic_leave':
        return leaveTopic(ws);
      case 'bot':
        return startBotChat(ws);
      case 'chat':
        return handleChat(ws, m);
      case 'icebreaker':
        return handleIcebreaker(ws, now);
      case 'react':
        return handleReact(ws, m);
      case 'report':
        return handleReport(ws, m, now);
      default:
        return;
    }
  }

  function onClose(ws) {
    const s = ws.s;
    if (!s.name || !clients.has(ws)) return;
    dequeue(ws);
    leaveRoom(ws);
    leaveTopic(ws);
    clients.delete(ws);
    if (s.mode === 'account') onlineAccounts.delete(s.name.toLowerCase());
    log(`frånkopplad: ${s.name}`);
    broadcastOnline();
  }

  function attach(ws, ip = 'okänd') {
    ws.s = newState();
    ws.s.ip = ip;
    ws.on('message', (data) => onMessage(ws, data));
    ws.on('close', () => onClose(ws));
  }

  // Körs varje sekund så att de som väntat klart på intressen eller samma person blir matchade
  function tick() {
    tryMatch('anon');
    tryMatch('account');
    broadcastTopics();
  }

  // Det startsidan visar innan man har anslutit. Inga namn.
  function lobby() {
    const day = Math.floor(Date.now() / 86400000);
    return { online: clients.size, topics: topicCounts(), question: ICEBREAKERS[day % ICEBREAKERS.length] };
  }

  // Admin

  function statusOf(ws) {
    if (ws.s.room) return 'chattar';
    if (ws.s.topic) return 'i ämnesrum';
    if (ws.s.queued) return 'söker';
    return 'ledig';
  }

  // Skickar aldrig med vad folk skriver
  function snapshot() {
    const now = Date.now();
    const list = [...clients];
    return {
      uptimeSec: Math.round((now - stats.startedAt) / 1000),
      online: clients.size,
      anon: list.filter((c) => c.s.mode === 'anon').length,
      account: list.filter((c) => c.s.mode === 'account').length,
      queued: queues.anon.length + queues.account.length,
      stats: { matches: stats.matches, messages: stats.messages, reports: stats.reports },
      rooms: [...rooms].map((r) => ({
        names: r.names,
        mode: r.mode,
        withBot: r.withBot,
        seconds: Math.round((now - r.startedAt) / 1000),
        messages: r.history.length,
      })),
      connected: list.map((c) => ({
        name: c.s.name,
        mode: c.s.mode,
        status: statusOf(c),
        partner: c.s.partner ? c.s.partner.s.name : null,
        interests: c.s.interests,
        seconds: Math.round((now - c.s.connectedAt) / 1000),
      })),
      onlineAccounts: [...onlineAccounts],
      topics: topicCounts(),
      conversations: conversations.count,
    };
  }

  function kick(name, reason = 'Du har kopplats bort av admin.') {
    const ws = findClient(name);
    if (!ws) return false;
    send(ws, { type: 'kicked', text: reason });
    log(`admin: kickade ${ws.s.name}`);
    ws.close();
    return true;
  }

  function announce(text) {
    for (const c of clients) send(c, { type: 'announce', text });
    log(`admin: meddelande till alla: ${text}`);
    return clients.size;
  }

  return {
    attach,
    tick,
    lobby,
    snapshot,
    kick,
    announce,
    get onlineCount() {
      return clients.size;
    },
  };
}

module.exports = { createHub, MAX_TEXT };
