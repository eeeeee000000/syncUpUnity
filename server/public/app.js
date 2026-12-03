'use strict';

// Webbversionen av syncUp. Samma meddelanden som Unity-appen.
// Vyer i chattskärmen: 'random' (slumpad), 'topic' (ämnesrum) och 'conv' (sparad chatt, bara konton).

const INTERESTS = [
  ['spel', 'Spel'], ['musik', 'Musik'], ['sport', 'Sport'], ['film', 'Film & serier'], ['bocker', 'Böcker'],
  ['mat', 'Mat'], ['djur', 'Djur'], ['resor', 'Resor'], ['teknik', 'Teknik'], ['konst', 'Konst'],
];
const INTEREST_LABEL = Object.fromEntries(INTERESTS);
const TOPIC_INFO = {
  spel: ['🎮', 'Tipsa om spel och hitta folk att lira med'],
  musik: ['🎵', 'Dela låtar och artister du gillar'],
  sport: ['⚽', 'Matcher, träning och favoritlag'],
  film: ['🎬', 'Vad ska man se härnäst?'],
  bocker: ['📚', 'Boktips och läsande'],
  mat: ['🍕', 'Recept och favoriträtter'],
  djur: ['🐾', 'Husdjur och gulliga djur'],
  resor: ['✈️', 'Drömresor och reseminnen'],
  teknik: ['💻', 'Datorer, mobiler och prylar'],
  konst: ['🎨', 'Teckna, måla och skapa'],
};
const MAX_INTERESTS = 5;
const REPORT_REASONS = ['Spam', 'Elakt språk', 'Olämpligt innehåll', 'Annat'];
const REACTIONS = ['♥', '★', '☺'];
const TYPING_RESEND_MS = 2500;
const TYPING_IDLE_MS = 3000;
const TYPING_SHOW_MS = 6000;
const MAX_ROWS = 200;
const LOBBY_REFRESH_MS = 15000;
const TOAST_MS = 5000;

const $ = (id) => document.getElementById(id);

const state = {
  ws: null,
  entry: 'home',
  pendingHello: null,
  afterWelcome: null, // vad som ska hända när man anslutit anonymt: { random } eller { topic }
  kickedReason: null,
  myName: null,
  mode: null, // 'anon' eller 'account'
  view: null, // 'random', 'topic' eller 'conv'
  partner: null,
  lastPartner: null, // går att rapportera även efter att personen lämnat
  partnerIsBot: false,
  topic: null,
  topicCount: 0,
  topicNames: new Set(), // de som skrivit eller är i rummet, för rapporter
  reportTarget: null,
  conv: null, // { chat, group, title, members, owner }
  convs: [],
  typingChat: null, // den sparade chatt som "skriver..." skickades till
  topicCounts: {},
  online: 0,
  canReport: false,
  interests: new Set(),
  typingSentAt: 0,
  typingIdleTimer: null,
  partnerTypingTimer: null,
  toastTimer: null,
  reactions: new Map(), // meddelande-id -> Map(namn -> tecken)
};

// Skärmar
function show(screen) {
  for (const id of ['home', 'auth', 'lobby', 'chat']) $(id).classList.toggle('hidden', id !== screen);
  if (screen === 'chat' && !$('chatInput').disabled) $('chatInput').focus();
  if (screen === 'home') refreshLobbyInfo();
}

const visible = (id) => !$(id).classList.contains('hidden');

// Tillbaka till där man kom ifrån: listan för konton, startsidan annars
function goBack() {
  stopTyping();
  setPartnerTyping(false);
  $('groupModal').classList.add('hidden');
  state.view = null;
  state.conv = null;
  state.topic = null;
  clearChat();
  if (state.mode === 'account') {
    renderLobby();
    show('lobby');
  } else {
    show('home');
  }
}

function setEntryStatus(text) {
  $('homeStatus').textContent = state.entry === 'home' ? text : '';
  $('authStatus').textContent = state.entry === 'auth' ? text : '';
}

function buildInterests() {
  for (const [id, label] of INTERESTS) {
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.addEventListener('change', () => {
      if (box.checked && state.interests.size >= MAX_INTERESTS) box.checked = false;
      else if (box.checked) state.interests.add(id);
      else state.interests.delete(id);
    });
    const chip = document.createElement('label');
    chip.append(box, text('span', label));
    $('interests').appendChild(chip);
  }
}

function buildReasons() {
  for (const reason of REPORT_REASONS) {
    const b = document.createElement('button');
    b.textContent = reason;
    b.addEventListener('click', () => {
      if (state.view === 'topic') {
        if (!state.reportTarget) return;
        send({ type: 'report', reason, target: state.reportTarget });
      } else {
        send({ type: 'report', reason });
      }
      $('reportModal').classList.add('hidden');
    });
    $('reasons').appendChild(b);
  }
}

// Ämnesrummen på startsidan och i listan
function renderTopics(containerId) {
  const grid = $(containerId);
  grid.replaceChildren();
  for (const [id, label] of INTERESTS) {
    const [icon, description] = TOPIC_INFO[id];
    const count = state.topicCounts[id] || 0;
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'topic';
    const head = document.createElement('span');
    head.className = 'topic-head';
    head.append(text('span', icon, 'topic-icon'), text('span', label, 'topic-name'));
    card.append(head, text('span', description, 'topic-desc'), text('span', count ? count + ' här nu' : 'Tomt, var först!', count ? 'topic-count on' : 'topic-count'));
    card.addEventListener('click', () => enterTopic(id));
    grid.appendChild(card);
  }
}

function renderAllTopics() {
  renderTopics('homeTopics');
  renderTopics('lobbyTopics');
}

// Startsidan hämtar antal online och dagens fråga utan att ansluta
async function refreshLobbyInfo() {
  try {
    const res = await fetch('/api/lobby', { cache: 'no-store' });
    if (!res.ok) throw new Error(res.status);
    const data = await res.json();
    state.topicCounts = Object.fromEntries(data.topics.map((t) => [t.id, t.count]));
    $('liveCount').textContent =
      data.online === 0 ? 'Ingen online än, bli den första!' : data.online === 1 ? '1 person online just nu' : data.online + ' personer online just nu';
    $('dailyQuestion').textContent = data.question;
    renderAllTopics();
  } catch {
    $('liveCount').textContent = 'Servern vaknar, vänta lite...';
  }
}

setInterval(() => {
  if (visible('home')) refreshLobbyInfo();
}, LOBBY_REFRESH_MS);

// Nätverk
function serverUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return proto + '//' + (location.host || 'localhost:8080');
}

function send(obj) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(obj));
}

const connected = () => state.ws && state.ws.readyState === WebSocket.OPEN && state.myName;

function connect(hello, entry) {
  closeSocket();
  state.entry = entry;
  state.pendingHello = hello;
  state.kickedReason = null;
  setEntryStatus('Ansluter...');

  const ws = new WebSocket(serverUrl());
  state.ws = ws;
  ws.addEventListener('open', () => {
    send(state.pendingHello);
    state.pendingHello = null;
  });
  ws.addEventListener('message', (ev) => {
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (m && typeof m.type === 'string') handleMessage(m);
  });
  ws.addEventListener('close', () => {
    if (state.ws !== ws) return; // gammal anslutning
    state.ws = null;
    const reason = state.kickedReason || 'Anslutningen bröts.';
    resetSession();
    show(state.entry);
    setEntryStatus(reason);
  });
}

function closeSocket() {
  const ws = state.ws;
  state.ws = null;
  if (ws) ws.close();
}

// Det man klickade på innan man var ansluten görs när servern svarat
function runAfterWelcome() {
  const next = state.afterWelcome;
  state.afterWelcome = null;
  if (next && next.topic) enterTopic(next.topic);
  else startRandom();
}

function startRandom() {
  state.view = 'random';
  state.partner = null;
  state.canReport = false;
  clearChat();
  show('chat');
  send({ type: 'find', interests: [...state.interests] });
  refreshUi();
}

function enterTopic(id) {
  if (!connected()) {
    state.afterWelcome = { topic: id };
    connect({ type: 'anon' }, 'home');
    return;
  }
  state.view = 'topic';
  state.topic = id;
  state.topicCount = 0;
  state.topicNames.clear();
  clearChat();
  addSystem('Går in i rummet...');
  show('chat');
  send({ type: 'topic_join', topic: id });
  refreshUi();
}

function openConv(id) {
  // Lämna slumpchatten eller ämnesrummet, t.ex. om man klickade på en notis därifrån
  stopTyping();
  setPartnerTyping(false);
  if (state.view === 'random' || state.view === 'topic') send({ type: 'leave' });
  state.partner = null;
  state.view = 'conv';
  state.conv = { chat: id, group: false, title: '', members: [], owner: '' };
  clearChat();
  addSystem('Hämtar chatten...');
  show('chat');
  send({ type: 'conv_open', chat: id });
  refreshUi();
}

function handleMessage(m) {
  switch (m.type) {
    case 'welcome':
      state.myName = m.name;
      state.mode = 'anon';
      setEntryStatus('');
      runAfterWelcome();
      break;

    case 'auth_ok':
      state.myName = m.name;
      state.mode = 'account';
      setEntryStatus('');
      renderLobby();
      show('lobby');
      break;

    case 'auth_error':
      closeSocket();
      show('auth');
      $('authStatus').textContent = m.error;
      break;

    case 'searching':
      if (state.view !== 'random') break;
      state.partner = null;
      state.canReport = false;
      refreshUi();
      addSystem('Söker...');
      break;

    case 'matched':
      if (state.view !== 'random') break; // man hann gå tillbaka innan matchningen kom
      state.partner = m.partner;
      state.lastPartner = m.partner;
      state.partnerIsBot = !!m.bot;
      state.canReport = !m.bot;
      clearChat();
      show('chat');
      addSystem('Ansluten till ' + m.partner + (m.bot ? ' (testbot)' : '') + '.');
      if (m.common && m.common.length) {
        addSystem('Gemensamt: ' + m.common.map((i) => INTEREST_LABEL[i] || i).join(', ').toLowerCase() + '.');
      }
      refreshUi();
      $('chatInput').focus();
      break;

    case 'chat':
      if (state.view !== 'random' && state.view !== 'topic') break;
      if (m.sender !== state.myName) {
        setPartnerTyping(false);
        notify();
      }
      if (state.view === 'topic') state.topicNames.add(m.sender);
      addChat(m.sender, m.text, m.id, { showName: state.view === 'topic' });
      break;

    case 'reaction':
      setReaction(m.id, m.sender, m.text);
      break;

    case 'typing': {
      // chat är satt när någon skriver i en sparad chatt, då syns det bara om man har den öppen
      const here = m.chat ? state.view === 'conv' && state.conv && state.conv.chat === m.chat : state.view !== 'conv';
      if (here) setPartnerTyping(m.on, m.sender);
      break;
    }

    case 'icebreaker':
      addIcebreaker(m.sender, m.text);
      break;

    case 'partner_left':
      if (state.view !== 'random') break;
      addSystem(state.partner + ' lämnade.');
      state.partner = null;
      setPartnerTyping(false);
      refreshUi();
      break;

    case 'topics':
      state.topicCounts = Object.fromEntries(m.topics.map((t) => [t.id, t.count]));
      renderAllTopics();
      break;

    case 'topic_joined':
      if (state.view !== 'topic' || state.topic !== m.topic) break;
      state.topicCount = m.count;
      state.topicNames = new Set(m.members.filter((n) => n !== state.myName));
      clearChat();
      for (const h of m.history) {
        state.topicNames.add(h.sender);
        addChat(h.sender, h.text, h.id, { showName: true });
      }
      if (m.history.length) addSystem('Det här skrevs innan du kom.');
      addSystem(m.count > 1 ? `Du är i rummet med ${m.count - 1} till. Säg hej!` : 'Du är först här. Säg hej så fort någon kommer!');
      refreshUi();
      $('chatInput').focus();
      break;

    case 'topic_presence':
      if (state.view !== 'topic') break;
      state.topicCount = m.count;
      if (m.on) state.topicNames.add(m.name);
      addSystem(m.name + (m.on ? ' kom in.' : ' gick.'));
      refreshUi();
      break;

    case 'convs':
      state.convs = m.list;
      if (state.view === 'conv' && state.conv) {
        const current = m.list.find((c) => c.id === state.conv.chat);
        if (current) {
          // Någon annan bytte namn: visa det nya i rutan, om man inte håller på att skriva där
          if (current.title !== state.conv.title && document.activeElement !== $('groupTitle')) $('groupTitle').value = current.title;
          Object.assign(state.conv, { title: current.title, members: current.members, owner: current.owner });
          current.unread = 0; // man läser den just nu
          refreshUi();
          if (visible('groupModal')) renderGroupModal();
        } else if (state.conv.title) {
          // Chatten finns inte längre i listan: man har tagits bort ur gruppen
          goBack();
          showToast('Du är inte med i gruppen längre.');
          return;
        }
      }
      renderLobby();
      break;

    case 'conv_history': {
      // Bara om man väntar på den: man skapade chatten eller har den öppen. Annars hann man gå någon annanstans.
      const waiting = visible('convModal') || (state.view === 'conv' && state.conv && state.conv.chat === m.chat);
      if (!waiting) break;
      $('convModal').classList.add('hidden');
      state.view = 'conv';
      state.conv = { chat: m.chat, group: m.group, title: m.title, members: m.members, owner: m.owner };
      clearChat();
      show('chat');
      for (const msg of m.messages) addConvMessage(msg);
      if (!m.messages.length) addSystem('Inga meddelanden än. Skriv något!');
      markConvRead(m.chat);
      refreshUi();
      $('chatInput').focus();
      break;
    }

    case 'conv_msg':
      onConvMessage(m);
      break;

    case 'conv_error':
      if (visible('convModal')) $('convStatus').textContent = m.error;
      else if (visible('groupModal')) $('groupStatus').textContent = m.error;
      else if (state.view === 'conv') addSystem(m.error);
      else showToast(m.error);
      break;

    case 'info':
      if (state.view) addSystem(m.text);
      else showToast(m.text);
      break;

    case 'announce':
      if (state.view) addAnnounce(m.text);
      else showToast('Från admin: ' + m.text);
      notify();
      break;

    case 'kicked':
      state.kickedReason = m.text;
      break;

    case 'online':
      state.online = m.online;
      refreshUi();
      renderLobbyMeta();
      break;
  }
}

// Sparade chattar

function onConvMessage(m) {
  const viewing = state.view === 'conv' && state.conv && state.conv.chat === m.chat;
  if (viewing) {
    if (m.sender && m.sender !== state.myName) notify();
    addConvMessage(m);
    send({ type: 'conv_read', chat: m.chat });
  }

  // Uppdatera listan direkt, servern skickar inte hela listan för varje meddelande
  const summary = state.convs.find((c) => c.id === m.chat);
  if (summary) {
    summary.last = { sender: m.sender || '', text: m.text, t: m.t };
    summary.updated = m.t;
    if (!viewing && m.sender && m.sender !== state.myName) summary.unread++;
    state.convs.sort((a, b) => b.updated - a.updated);
    renderLobby();
  }
  if (!viewing && m.sender && m.sender !== state.myName) {
    notify();
    showToast(m.sender + ': ' + m.text, () => openConv(m.chat));
  }
}

function addConvMessage(msg) {
  if (!msg.sender) return addSystem(msg.text);
  addChat(msg.sender, msg.text, null, { showName: state.conv && state.conv.group, t: msg.t });
}

function markConvRead(id) {
  const summary = state.convs.find((c) => c.id === id);
  if (summary) summary.unread = 0;
  renderLobby();
}

function renderLobbyMeta() {
  if (!state.myName) return;
  const unread = state.convs.reduce((sum, c) => sum + c.unread, 0);
  $('lobbyMeta').textContent = [state.online ? state.online + ' online' : '', unread ? unread + ' olästa' : '']
    .filter(Boolean)
    .join('  ·  ');
}

function renderLobby() {
  if (state.mode !== 'account') return;
  $('meName').textContent = state.myName;
  setAvatar($('meAvatar'), state.myName);
  renderLobbyMeta();

  const list = $('convList');
  list.replaceChildren();
  $('convEmpty').classList.toggle('hidden', state.convs.length > 0);
  for (const c of state.convs) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'conv' + (c.unread ? ' unread' : '');
    const avatar = text('div', '', 'avatar small');
    setAvatar(avatar, c.title);
    const body = document.createElement('div');
    body.className = 'conv-body';
    const preview = c.last ? (c.last.sender ? (c.last.sender === state.myName ? 'Du' : c.last.sender) + ': ' : '') + c.last.text : 'Inga meddelanden än';
    body.append(text('div', c.title + (c.group ? '  ·  ' + c.members.length + ' pers' : ''), 'conv-title'), text('div', preview, 'conv-last'));
    item.append(avatar, body);
    if (c.unread) item.appendChild(text('span', String(c.unread), 'badge'));
    else if (c.last) item.appendChild(text('span', time(c.last.t), 'conv-time'));
    item.addEventListener('click', () => openConv(c.id));
    list.appendChild(item);
  }
}

function openConvModal() {
  $('convMembers').value = '';
  $('convTitle').value = '';
  $('convStatus').textContent = '';
  $('convModal').classList.remove('hidden');
  $('convMembers').focus();
}

// Gruppens inställningar: byta namn, se och ta bort medlemmar, lägga till, lämna
function openGroupModal() {
  $('groupTitle').value = state.conv.title;
  $('groupAdd').value = '';
  $('groupStatus').textContent = '';
  renderGroupModal();
  $('groupModal').classList.remove('hidden');
}

function renderGroupModal() {
  const c = state.conv;
  const iOwn = c.owner === state.myName;
  $('groupCount').textContent = c.members.length + (c.members.length === 1 ? ' person' : ' personer');
  const list = $('groupMembers');
  list.replaceChildren();
  for (const name of c.members) {
    const row = document.createElement('div');
    row.className = 'member';
    const avatar = text('div', '', 'avatar small');
    setAvatar(avatar, name);
    row.append(avatar, text('span', name === state.myName ? name + ' (du)' : name, 'name'));
    if (name === c.owner) row.appendChild(text('span', 'skapade gruppen', 'tag'));
    else if (iOwn) {
      const remove = text('button', 'Ta bort', 'red');
      remove.type = 'button';
      remove.addEventListener('click', () => {
        if (!confirm('Ta bort ' + name + ' från gruppen?')) return;
        $('groupStatus').textContent = '';
        send({ type: 'conv_remove', chat: c.chat, name });
      });
      row.appendChild(remove);
    }
    list.appendChild(row);
  }
}

// Liten ruta längst ner, t.ex. när någon skriver i en annan chatt
function showToast(message, onClick) {
  const toast = $('toast');
  toast.textContent = message;
  toast.onclick = () => {
    toast.classList.add('hidden');
    if (onClick) onClick();
  };
  toast.classList.remove('hidden');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.add('hidden'), TOAST_MS);
}

function resetSession() {
  state.partner = null;
  state.partnerIsBot = false;
  state.myName = null;
  state.mode = null;
  state.view = null;
  state.topic = null;
  state.conv = null;
  state.convs = [];
  state.afterWelcome = null;
  state.online = 0;
  state.canReport = false;
  state.typingSentAt = 0;
  state.typingChat = null;
  for (const id of ['convModal', 'groupModal', 'reportModal']) $(id).classList.add('hidden');
  setPartnerTyping(false);
  clearChat();
  refreshUi();
}

function refreshUi() {
  const view = state.view;
  const has = state.partner !== null;
  const can = view === 'random' ? has : view === 'topic' || view === 'conv';
  const group = view === 'conv' && state.conv && state.conv.group;

  if (view === 'topic') {
    $('chatName').textContent = '#' + (INTEREST_LABEL[state.topic] || state.topic);
    $('chatMeta').textContent = state.topicCount ? state.topicCount + ' i rummet' : '';
    setAvatar($('avatar'), null, (TOPIC_INFO[state.topic] || ['#'])[0]);
  } else if (view === 'conv') {
    const c = state.conv;
    $('chatName').textContent = c.title || '...';
    $('chatMeta').textContent = c.group ? c.members.join(', ') : 'Sparad chatt';
    setAvatar($('avatar'), c.title || null);
  } else {
    $('chatName').textContent = has ? state.partner : 'Söker...';
    $('chatMeta').textContent = [state.partnerIsBot && has ? 'testbot' : '', state.online > 0 ? state.online + ' online' : '']
      .filter(Boolean)
      .join('  ·  ');
    setAvatar($('avatar'), has ? state.partner : null);
  }

  $('chatInput').disabled = !can;
  $('sendBtn').disabled = !can;
  $('iceBtn').disabled = !can;
  $('reportBtn').disabled = view === 'random' ? !state.canReport : false;
  $('botBtn').classList.toggle('hidden', view !== 'random' || has);
  $('nextBtn').classList.toggle('hidden', view !== 'random');
  $('iceBtn').classList.toggle('hidden', view === 'conv');
  $('reportBtn').classList.toggle('hidden', view === 'conv');
  $('groupBtn').classList.toggle('hidden', !group);
  $('leaveBtn').textContent = view === 'random' && state.mode !== 'account' ? 'Lämna' : 'Tillbaka';
}

// "Skriver..." I en sparad chatt skickas chattens id med.
function onTyping() {
  if (!state.view || (state.view === 'random' && !state.partner)) return;
  const chat = state.view === 'conv' && state.conv ? state.conv.chat : null;
  const now = Date.now();
  if (now - state.typingSentAt > TYPING_RESEND_MS || chat !== state.typingChat) {
    state.typingSentAt = now;
    state.typingChat = chat;
    send(chat ? { type: 'typing', on: true, chat } : { type: 'typing', on: true });
  }
  clearTimeout(state.typingIdleTimer);
  state.typingIdleTimer = setTimeout(stopTyping, TYPING_IDLE_MS);
}

function stopTyping() {
  clearTimeout(state.typingIdleTimer);
  if (!state.typingSentAt) return;
  const chat = state.typingChat;
  state.typingSentAt = 0;
  state.typingChat = null;
  send(chat ? { type: 'typing', on: false, chat } : { type: 'typing', on: false });
}

// I ämnesrum skickar servern med vem som skriver
function setPartnerTyping(on, who) {
  clearTimeout(state.partnerTypingTimer);
  const name = who || state.partner;
  $('typing').textContent = on && name ? name + ' skriver...' : '';
  if (on) state.partnerTypingTimer = setTimeout(() => setPartnerTyping(false), TYPING_SHOW_MS);
}

// Ljud
let audio = null;

// Pling när fliken inte är i fokus
function notify() {
  if (document.hasFocus()) return;
  try {
    audio = audio || new AudioContext();
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    osc.frequency.value = 880;
    gain.gain.setValueAtTime(0.15, audio.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.25);
    osc.connect(gain).connect(audio.destination);
    osc.start();
    osc.stop(audio.currentTime + 0.25);
  } catch {
    // inget ljud i den här webbläsaren
  }
}

// Meddelandelistan
const time = (t) => new Date(t || Date.now()).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });

function text(tag, value, className) {
  const node = document.createElement(tag);
  node.textContent = value; // aldrig innerHTML
  if (className) node.className = className;
  return node;
}

// Samma färger och uträkning som i Unity
const AVATAR_COLORS = ['#5b6ee1', '#3f9e8f', '#c0703f', '#9a5bc4', '#c2577a', '#5f8f3e'];

function setAvatar(avatar, name, icon) {
  if (icon) {
    avatar.textContent = icon;
    avatar.style.background = '';
    return;
  }
  if (!name) {
    avatar.textContent = '?';
    avatar.style.background = '';
    return;
  }
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  avatar.textContent = name[0].toUpperCase();
  avatar.style.background = AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

function addRow(node, forceScroll = false) {
  const list = $('messages');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 80;
  list.appendChild(node);
  while (list.children.length > MAX_ROWS) list.firstChild.remove();
  if (atBottom || forceScroll) list.scrollTop = list.scrollHeight;
}

// showName: namnet ovanför första bubblan när flera kan skriva (ämnesrum och grupper)
function addChat(sender, value, id, { showName = false, t } = {}) {
  const mine = sender === state.myName;
  const last = $('messages').lastElementChild;
  const row = document.createElement('div');
  // lite luft när en ny person börjar skriva
  const sameSender = last && last.classList.contains('row') && last.dataset.sender === sender;
  if (showName && !mine && !sameSender) addRow(text('div', sender, 'sender'));
  row.className = 'row ' + (mine ? 'me' : 'them') + (sameSender ? '' : ' first');
  row.dataset.sender = sender;
  const bubble = text('div', value, 'bubble');
  if (id) {
    row.dataset.id = id;
    bubble.title = 'Klicka för att reagera';
    bubble.addEventListener('click', () => togglePicker(row));
  }
  row.append(bubble, text('span', time(t), 'time'));
  addRow(row, mine);
}

// Reaktioner
function togglePicker(row) {
  const open = $('messages').querySelector('.picker');
  const wasThisRow = open && open.previousElementSibling === row;
  if (open) open.remove();
  if (wasThisRow) return;

  const picker = document.createElement('div');
  picker.className = 'picker ' + (row.classList.contains('me') ? 'me' : 'them');
  for (const emoji of REACTIONS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = emoji;
    b.addEventListener('click', () => {
      send({ type: 'react', id: Number(row.dataset.id), text: emoji });
      picker.remove();
    });
    picker.appendChild(b);
  }
  row.after(picker);
}

function setReaction(id, sender, emoji) {
  if (!state.reactions.has(id)) state.reactions.set(id, new Map());
  const onMessage = state.reactions.get(id);
  if (emoji) onMessage.set(sender, emoji);
  else onMessage.delete(sender);

  const row = $('messages').querySelector('.row[data-id="' + id + '"]');
  if (!row) return;
  const counts = new Map();
  for (const e of onMessage.values()) counts.set(e, (counts.get(e) || 0) + 1);
  const label = [...counts].map(([e, n]) => (n > 1 ? e + ' ' + n : e)).join('  ');

  let badge = row.querySelector('.reacts');
  if (!label) {
    if (badge) badge.remove();
    row.classList.remove('reacted');
    return;
  }
  if (!badge) {
    badge = text('span', '', 'reacts');
    row.querySelector('.bubble').appendChild(badge);
  }
  badge.textContent = label;
  row.classList.add('reacted');
}

function addSystem(value) {
  addRow(text('div', value, 'system'));
}

function addNotice(title, value) {
  const box = document.createElement('div');
  box.className = 'notice';
  box.append(text('b', title), value);
  addRow(box);
}

function addIcebreaker(sender, value) {
  addNotice('Fråga från ' + (sender === state.myName ? 'dig' : sender), value);
}

function addAnnounce(value) {
  addNotice('Meddelande från admin', value);
}

function clearChat() {
  $('messages').replaceChildren();
  $('typing').textContent = '';
  state.reactions.clear();
}

// Rapportera: i ämnesrum väljer man först vem
function openReport() {
  const inTopic = state.view === 'topic';
  state.reportTarget = null;
  $('reportWho').classList.toggle('hidden', !inTopic);
  $('reportName').textContent = inTopic ? '' : state.lastPartner || '';
  if (inTopic) {
    const targets = $('reportTargets');
    targets.replaceChildren();
    for (const name of [...state.topicNames].filter((n) => n !== state.myName)) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = name;
      b.addEventListener('click', () => {
        state.reportTarget = name;
        for (const other of targets.children) other.classList.toggle('on', other === b);
      });
      targets.appendChild(b);
    }
    if (!targets.children.length) targets.appendChild(text('p', 'Ingen har skrivit här än.', 'sub'));
  }
  $('reportModal').classList.remove('hidden');
}

// Knappar
$('anonBtn').addEventListener('click', () => {
  if (connected()) return startRandom();
  state.afterWelcome = { random: true };
  connect({ type: 'anon' }, 'home');
});

$('openAuthBtn').addEventListener('click', () => {
  $('authStatus').textContent = '';
  show('auth');
  $('userInput').focus();
});

$('authBackBtn').addEventListener('click', () => show('home'));

$('authForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const type = e.submitter && e.submitter.dataset.auth === 'register' ? 'register' : 'login';
  const name = $('userInput').value.trim();
  const password = $('passInput').value;
  if (name.length < 3) {
    $('authStatus').textContent = 'Skriv ett användarnamn med minst 3 tecken.';
    return;
  }
  if (!password || (type === 'register' && password.length < 6)) {
    $('authStatus').textContent = type === 'register' ? 'Lösenordet måste vara minst 6 tecken.' : 'Skriv ditt lösenord.';
    return;
  }
  connect({ type, name, password }, 'auth');
});

$('sendForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = $('chatInput').value.trim();
  if (!value || $('chatInput').disabled) return;
  if (state.view === 'conv') send({ type: 'conv_send', chat: state.conv.chat, text: value });
  else send({ type: 'chat', text: value });
  stopTyping();
  $('chatInput').value = '';
  $('chatInput').focus();
});

$('chatInput').addEventListener('input', onTyping);

$('nextBtn').addEventListener('click', () => {
  clearChat();
  stopTyping();
  setPartnerTyping(false);
  state.canReport = false;
  send({ type: 'next' });
});

$('botBtn').addEventListener('click', () => send({ type: 'bot' }));
$('iceBtn').addEventListener('click', () => send({ type: 'icebreaker' }));

$('reportBtn').addEventListener('click', openReport);
$('reportCancel').addEventListener('click', () => $('reportModal').classList.add('hidden'));

$('leaveBtn').addEventListener('click', () => {
  if (state.view === 'random' || state.view === 'topic') send({ type: 'leave' });
  goBack();
});

$('groupBtn').addEventListener('click', openGroupModal);
$('groupClose').addEventListener('click', () => $('groupModal').classList.add('hidden'));
$('leaveGroupBtn').addEventListener('click', () => {
  if (!state.conv || !confirm('Lämna gruppen ' + state.conv.title + '?')) return;
  stopTyping(); // innan man lämnar, efteråt tar servern inte emot det
  send({ type: 'conv_leave', chat: state.conv.chat });
  goBack();
});

$('renameForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const title = $('groupTitle').value.trim();
  if (!title || title === state.conv.title) return;
  $('groupStatus').textContent = '';
  send({ type: 'conv_rename', chat: state.conv.chat, title });
});

$('addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const name = $('groupAdd').value.trim();
  if (!name) return;
  $('groupStatus').textContent = '';
  send({ type: 'conv_add', chat: state.conv.chat, name });
  $('groupAdd').value = '';
});

$('lobbyRandomBtn').addEventListener('click', startRandom);
$('newConvBtn').addEventListener('click', openConvModal);
$('convCancel').addEventListener('click', () => $('convModal').classList.add('hidden'));

$('convForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const names = $('convMembers').value.split(',').map((n) => n.trim()).filter(Boolean);
  if (!names.length) {
    $('convStatus').textContent = 'Skriv minst ett användarnamn.';
    return;
  }
  $('convStatus').textContent = 'Skapar...';
  send({ type: 'conv_create', members: names, title: $('convTitle').value.trim() });
});

$('logoutBtn').addEventListener('click', () => {
  closeSocket();
  resetSession();
  setEntryStatus('');
  show('home');
});

buildInterests();
buildReasons();
renderAllTopics();
refreshLobbyInfo();
refreshUi();
