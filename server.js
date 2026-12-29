'use strict';
/*
 * BOXING CHAMPIONS 3D — online server (v1)
 * Zero external dependencies: Node.js >= 18 built-ins only.
 *
 * - HTTP: GET /health, GET /ranking, GET /clubs  (CORS open for the game)
 * - WebSocket (JSON text): rooms with code, match relay, reconnect,
 *   profiles, world ranking, clubs. See README.md for the full protocol.
 *
 * Env: PORT (default 8080), HOST (default 0.0.0.0),
 *      DATA_FILE (default ./data/store.json),
 *      RECONNECT_GRACE_MS (default 60000),
 *      ROOM_TTL_MS (default 1800000 = 30 min inactive lobby/finished room)
 */
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { attachWebSocket } = require('./lib/websocket');
const { Store, hashToken, newId, newToken } = require('./lib/store');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'store.json');
const GRACE_MS = Number(process.env.RECONNECT_GRACE_MS || 60000);
const ROOM_TTL_MS = Number(process.env.ROOM_TTL_MS || 30 * 60 * 1000);
const MAX_MESSAGE_BYTES = 8192;
const MAX_MSGS_PER_SEC = 120;      // per connection, generous for move updates
const MAX_FAILED_JOINS_PER_MIN = 10; // per IP, anti code-guessing

const store = new Store(DATA_FILE);
const rooms = new Map();       // code -> room
const connections = new Set(); // live WS connections (with .session attached)
const failedJoins = new Map(); // ip -> [timestamps]

// ---------------------------------------------------------------- helpers
const now = () => Date.now();
const clampNum = (v, min, max, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
function cleanStr(v, maxLen) {
  if (typeof v !== 'string') return '';
  // strip control chars, collapse whitespace, cap length
  return v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}
function cleanCountry(v) {
  const s = cleanStr(v, 30);
  return /^[A-Za-z]{2,3}$/.test(s) ? s.toUpperCase() : s;
}

// Room codes: WORD-#### with digits 2-9 only (no 0/1 ambiguity), e.g. LION-4829
const CODE_WORDS = ['LION', 'WOLF', 'BEAR', 'HAWK', 'BULL', 'STAR', 'GOLD', 'KING',
  'RING', 'FIRE', 'BOLT', 'IRON', 'JADE', 'ONYX', 'APEX', 'FURY'];
function makeRoomCode() {
  for (let attempt = 0; attempt < 200; attempt++) {
    const word = CODE_WORDS[crypto.randomInt(CODE_WORDS.length)];
    let digits = '';
    for (let i = 0; i < 4; i++) digits += String(2 + crypto.randomInt(8)); // 2..9
    const code = `${word}-${digits}`;
    if (!rooms.has(code)) return code;
  }
  return null;
}
function normalizeCode(v) {
  if (typeof v !== 'string') return '';
  return v.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 16);
}

function send(conn, obj) {
  if (conn && !conn.closed) conn.send(JSON.stringify(obj));
}
function sendError(conn, reqId, code, messageRo, messageEn) {
  send(conn, { type: 'error', reqId: reqId || null, code, message: messageRo, messageEn });
}

// ---------------------------------------------------------------- room model
// room: { code, state: 'lobby'|'fighting'|'finished', createdAt, lastActivityAt,
//         players: { host: player|null, guest: player|null }, match: {...}|null }
// player: { role, conn|null, connected, sessionTokenHash, profileId|null,
//           name, nickname, country, boxer, ready, rematch, disconnectedAt, graceTimer }
function publicPlayer(p) {
  if (!p) return null;
  return {
    role: p.role, name: p.name, nickname: p.nickname, country: p.country,
    boxer: p.boxer || null, profileId: p.profileId || null,
    ready: Boolean(p.ready), connected: Boolean(p.connected),
  };
}
function publicRoom(room) {
  return {
    code: room.code,
    state: room.state,
    host: publicPlayer(room.players.host),
    guest: publicPlayer(room.players.guest),
    matchId: room.match ? room.match.id : null,
    round: room.match ? room.match.round : null,
  };
}
function opponentOf(room, role) {
  return role === 'host' ? room.players.guest : room.players.host;
}
function broadcastRoom(room, obj, exceptConn = null) {
  for (const role of ['host', 'guest']) {
    const p = room.players[role];
    if (p && p.conn && p.conn !== exceptConn) send(p.conn, obj);
  }
}
function touch(room) { room.lastActivityAt = now(); }

function makePlayer(role, conn, info) {
  const sessionToken = newToken();
  const profile = conn.session.profile || null;
  return {
    role,
    conn,
    connected: true,
    sessionToken, // returned to the owner once; only its hash is compared later
    sessionTokenHash: hashToken(sessionToken),
    profileId: profile ? profile.id : null,
    name: cleanStr(info.name, 40) || (profile ? profile.name : '') || (role === 'host' ? 'Gazda' : 'Invitat'),
    nickname: cleanStr(info.nickname, 30) || (profile ? profile.nickname : ''),
    country: cleanCountry(info.country) || (profile ? profile.country : ''),
    boxer: cleanStr(info.boxer, 40) || null,
    ready: false,
    rematch: false,
    disconnectedAt: null,
    graceTimer: null,
  };
}

function startMatch(room) {
  room.state = 'fighting';
  room.match = {
    id: newId('m'),
    startedAt: now(),
    round: 1,
    seq: 0,
    reports: {},        // role -> { winnerRole, method }
    scoreReports: {},   // role -> last score_report
    finished: false,
  };
  for (const role of ['host', 'guest']) {
    const p = room.players[role];
    if (p) { p.ready = false; p.rematch = false; }
  }
  touch(room);
  broadcastRoom(room, {
    type: 'match_started',
    code: room.code,
    matchId: room.match.id,
    startedAt: room.match.startedAt,
    room: publicRoom(room),
  });
}

function finishMatch(room, { winnerRole, method, reason }) {
  if (!room.match || room.match.finished) return;
  room.match.finished = true;
  room.state = 'finished';
  const host = room.players.host;
  const guest = room.players.guest;
  const winner = winnerRole === 'host' ? host : winnerRole === 'guest' ? guest : null;
  // Ranking counts ONLY when both players have distinct registered profiles.
  // Otherwise history is recorded with null ids and NO stats change.
  const counted = Boolean(
    host && guest && host.profileId && guest.profileId && host.profileId !== guest.profileId
  );
  let hostProfile = null;
  let guestProfile = null;
  if (counted) {
    const r = store.recordResult({
      matchId: room.match.id,
      hostProfileId: host.profileId,
      guestProfileId: guest.profileId,
      winnerProfileId: winner ? winner.profileId : null,
      method,
    });
    hostProfile = store.publicProfile(r.host);
    guestProfile = store.publicProfile(r.guest);
  } else {
    store.recordResult({
      matchId: room.match.id, hostProfileId: null, guestProfileId: null,
      winnerProfileId: null, method,
    });
    hostProfile = host && host.profileId ? store.publicProfile(store.getProfile(host.profileId)) : null;
    guestProfile = guest && guest.profileId ? store.publicProfile(store.getProfile(guest.profileId)) : null;
  }
  touch(room);
  broadcastRoom(room, {
    type: 'match_finished',
    code: room.code,
    matchId: room.match.id,
    winnerRole: winnerRole || null, // null = draw
    method,                          // KO | TKO | decision | draw | forfeit
    reason: reason || null,          // agreed | abandoned
    countedForRanking: counted,
    hostProfile, guestProfile,
    room: publicRoom(room),
  });
}

function closeRoom(room, reason) {
  for (const role of ['host', 'guest']) {
    const p = room.players[role];
    if (p && p.graceTimer) clearTimeout(p.graceTimer);
    if (p && p.conn) {
      p.conn.session.roomCode = null;
      p.conn.session.role = null;
    }
  }
  rooms.delete(room.code);
  if (reason) broadcastRoom(room, { type: 'room_closed', code: room.code, reason });
}

function removePlayer(room, role, { explicitLeave }) {
  const player = room.players[role];
  if (!player) return;
  if (player.graceTimer) clearTimeout(player.graceTimer);
  if (player.conn) {
    player.conn.session.roomCode = null;
    player.conn.session.role = null;
  }
  room.players[role] = null;
  const other = opponentOf(room, role);

  if (!other) { closeRoom(room, null); return; }

  if (room.state === 'fighting' && room.match && !room.match.finished) {
    // Abandoned mid-match: remaining player wins by forfeit.
    finishMatch(room, { winnerRole: other.role, method: 'forfeit', reason: 'abandoned' });
    return;
  }
  // Lobby/finished: host migration so the remaining player keeps the room.
  if (role === 'host' && other) {
    room.players.host = other;
    room.players.guest = null;
    other.role = 'host';
    other.ready = false;
    if (other.conn) other.conn.session.role = 'host';
    room.state = 'lobby';
    room.match = null;
    send(other.conn, {
      type: 'room_updated', code: room.code, youAre: 'host',
      note: 'Gazda a plecat. Acum ești gazda camerei.',
      room: publicRoom(room),
    });
  } else {
    room.state = room.state === 'finished' ? 'lobby' : room.state;
    if (room.state === 'lobby') room.match = null;
    broadcastRoom(room, { type: 'room_updated', code: room.code, room: publicRoom(room) });
  }
  touch(room);
  void explicitLeave;
}

function scheduleGraceExpiry(room, role) {
  const player = room.players[role];
  if (!player) return;
  if (player.graceTimer) clearTimeout(player.graceTimer);
  player.graceTimer = setTimeout(() => {
    const current = room.players[role];
    if (current && !current.connected) {
      const other = opponentOf(room, role);
      if (other && other.conn) {
        send(other.conn, {
          type: 'opponent_left', code: room.code, role,
          message: 'Adversarul nu s-a reconectat la timp.',
        });
      }
      removePlayer(room, role, { explicitLeave: false });
    }
  }, GRACE_MS);
  if (player.graceTimer.unref) player.graceTimer.unref();
}

// ---------------------------------------------------------------- game events
const PUNCH_TYPES = new Set(['jab', 'cross', 'hook', 'uppercut', 'body']);
const EVENT_KINDS = new Set([
  'move', 'punch', 'block', 'dodge', 'state', 'knockdown', 'count',
  'round_start', 'round_end', 'emote',
]);

function validateGameEvent(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = raw.kind;
  if (!EVENT_KINDS.has(kind)) return null;
  const ev = { kind };
  if (kind === 'move') {
    ev.x = clampNum(raw.x, -20, 20);
    ev.z = clampNum(raw.z, -20, 20);
    ev.rotY = clampNum(raw.rotY, -Math.PI * 4, Math.PI * 4);
    if (typeof raw.anim === 'string') ev.anim = cleanStr(raw.anim, 30);
  } else if (kind === 'punch') {
    if (!PUNCH_TYPES.has(raw.punchType)) return null;
    ev.punchType = raw.punchType;
    ev.hand = raw.hand === 'right' ? 'right' : 'left';
    ev.power = clampNum(raw.power, 0, 100, 50);
    if (raw.hit !== undefined) ev.hit = Boolean(raw.hit);
  } else if (kind === 'block' || kind === 'dodge') {
    ev.active = Boolean(raw.active);
    if (kind === 'dodge' && typeof raw.direction === 'string') {
      ev.direction = ['left', 'right', 'back'].includes(raw.direction) ? raw.direction : 'back';
    }
  } else if (kind === 'state') {
    ev.health = clampNum(raw.health, 0, 1000, 100);
    ev.stamina = clampNum(raw.stamina, 0, 1000, 100);
    ev.points = clampNum(raw.points, 0, 100000, 0);
    ev.round = Math.round(clampNum(raw.round, 1, 15, 1));
    ev.timer = clampNum(raw.timer, 0, 600, 0);
  } else if (kind === 'knockdown') {
    ev.who = raw.who === 'self' || raw.who === 'opponent' ? raw.who : 'self';
  } else if (kind === 'count') {
    ev.count = Math.round(clampNum(raw.count, 0, 10, 0));
  } else if (kind === 'round_start' || kind === 'round_end') {
    ev.round = Math.round(clampNum(raw.round, 1, 15, 1));
  } else if (kind === 'emote') {
    ev.emote = cleanStr(raw.emote, 30);
    if (!ev.emote) return null;
  }
  return ev;
}

// ---------------------------------------------------------------- message handling
function currentRoom(conn) {
  const code = conn.session.roomCode;
  return code ? rooms.get(code) || null : null;
}

function detachFromRoom(conn, { explicitLeave }) {
  const room = currentRoom(conn);
  const role = conn.session.role;
  if (!room || !role) return;
  const player = room.players[role];
  if (!player || player.conn !== conn) return;
  if (explicitLeave) {
    removePlayer(room, role, { explicitLeave: true });
    return;
  }
  // Unexpected disconnect: keep the slot for the grace period.
  player.connected = false;
  player.conn = null;
  player.disconnectedAt = now();
  conn.session.roomCode = null;
  conn.session.role = null;
  touch(room);
  const other = opponentOf(room, role);
  if (other && other.conn) {
    send(other.conn, {
      type: 'opponent_disconnected', code: room.code, role, graceMs: GRACE_MS,
      message: `Adversarul s-a deconectat. Poate reveni în ${Math.round(GRACE_MS / 1000)} secunde.`,
    });
  }
  scheduleGraceExpiry(room, role);
}

function failedJoin(ip) {
  const t = now();
  const list = (failedJoins.get(ip) || []).filter((x) => t - x < 60000);
  list.push(t);
  failedJoins.set(ip, list);
  return list.length;
}
function joinBlocked(ip) {
  const t = now();
  const list = (failedJoins.get(ip) || []).filter((x) => t - x < 60000);
  failedJoins.set(ip, list);
  return list.length >= MAX_FAILED_JOINS_PER_MIN;
}

const handlers = {
  hello(conn, msg) {
    let profile = null;
    if (msg.profileId && msg.profileToken) {
      profile = store.verifyProfile(cleanStr(msg.profileId, 60), String(msg.profileToken).slice(0, 128));
      if (!profile) {
        return sendError(conn, msg.reqId, 'bad_profile_token',
          'Profilul nu a putut fi verificat. Înregistrează-te din nou.',
          'Profile could not be verified. Register again.');
      }
      conn.session.profile = profile;
    }
    send(conn, {
      type: 'welcome', reqId: msg.reqId || null,
      playerId: conn.session.id,
      profile: profile ? store.publicProfile(profile) : null,
      serverTime: now(),
      version: 1,
    });
  },

  profile_register(conn, msg) {
    const name = cleanStr(msg.name, 40);
    const nickname = cleanStr(msg.nickname, 30);
    const country = cleanCountry(msg.country);
    if (!name && !nickname) {
      return sendError(conn, msg.reqId, 'invalid_profile',
        'Scrie un nume sau o poreclă.', 'Enter a name or nickname.');
    }
    const { profile, token } = store.createProfile({
      name: name || nickname, nickname, country,
    });
    conn.session.profile = profile;
    // Token is shown ONCE here; the game must save it on the phone.
    send(conn, {
      type: 'profile_created', reqId: msg.reqId || null,
      profile: store.publicProfile(profile),
      profileToken: token,
    });
  },

  profile_update(conn, msg) {
    const profile = conn.session.profile;
    if (!profile) return sendError(conn, msg.reqId, 'no_profile', 'Nu ai profil înregistrat.', 'No registered profile.');
    if (msg.name !== undefined) profile.name = cleanStr(msg.name, 40) || profile.name;
    if (msg.nickname !== undefined) profile.nickname = cleanStr(msg.nickname, 30);
    if (msg.country !== undefined) profile.country = cleanCountry(msg.country);
    store.save();
    send(conn, { type: 'profile_updated', reqId: msg.reqId || null, profile: store.publicProfile(profile) });
  },

  create_room(conn, msg) {
    if (currentRoom(conn)) detachFromRoom(conn, { explicitLeave: true });
    const code = makeRoomCode();
    if (!code) return sendError(conn, msg.reqId, 'server_full', 'Serverul e plin. Încearcă din nou.', 'Server is full. Try again.');
    const room = {
      code, state: 'lobby', createdAt: now(), lastActivityAt: now(),
      players: { host: null, guest: null }, match: null,
    };
    const player = makePlayer('host', conn, msg);
    room.players.host = player;
    rooms.set(code, room);
    conn.session.roomCode = code;
    conn.session.role = 'host';
    send(conn, {
      type: 'room_created', reqId: msg.reqId || null,
      code, role: 'host', sessionToken: player.sessionToken,
      room: publicRoom(room),
    });
  },

  join_room(conn, msg) {
    const ip = conn.remoteAddress;
    if (joinBlocked(ip)) {
      return sendError(conn, msg.reqId, 'too_many_attempts',
        'Prea multe încercări greșite. Așteaptă un minut.',
        'Too many wrong attempts. Wait a minute.');
    }
    const code = normalizeCode(msg.code);
    const room = rooms.get(code);
    if (!room) {
      failedJoin(ip);
      return sendError(conn, msg.reqId, 'room_not_found',
        'Codul nu există sau a expirat. Verifică codul.',
        'Code does not exist or has expired. Check the code.');
    }
    if (room.state === 'fighting') {
      return sendError(conn, msg.reqId, 'match_in_progress',
        'Meciul a început deja în această cameră.',
        'The match already started in this room.');
    }
    if (room.players.host && room.players.guest) {
      return sendError(conn, msg.reqId, 'room_full',
        'Camera e plină (2 jucători).', 'Room is full (2 players).');
    }
    if (currentRoom(conn)) detachFromRoom(conn, { explicitLeave: true });
    const role = room.players.host ? 'guest' : 'host';
    const player = makePlayer(role, conn, msg);
    room.players[role] = player;
    conn.session.roomCode = code;
    conn.session.role = role;
    touch(room);
    send(conn, {
      type: 'room_joined', reqId: msg.reqId || null,
      code, role, sessionToken: player.sessionToken,
      room: publicRoom(room),
    });
    broadcastRoom(room, { type: 'room_updated', code, room: publicRoom(room) }, conn);
  },

  reconnect(conn, msg) {
    const code = normalizeCode(msg.code);
    const room = rooms.get(code);
    const token = typeof msg.sessionToken === 'string' ? msg.sessionToken.slice(0, 128) : '';
    if (!room || !token) {
      return sendError(conn, msg.reqId, 'reconnect_failed',
        'Reconectarea a eșuat. Camera nu mai există.',
        'Reconnect failed. The room no longer exists.');
    }
    const tokenHash = hashToken(token);
    for (const role of ['host', 'guest']) {
      const p = room.players[role];
      if (p && p.sessionTokenHash === tokenHash) {
        if (p.connected && p.conn && p.conn !== conn) {
          return sendError(conn, msg.reqId, 'already_connected',
            'Acest loc e deja conectat.', 'This slot is already connected.');
        }
        if (currentRoom(conn) && conn.session.roomCode !== code) {
          detachFromRoom(conn, { explicitLeave: true });
        }
        if (p.graceTimer) { clearTimeout(p.graceTimer); p.graceTimer = null; }
        p.conn = conn;
        p.connected = true;
        p.disconnectedAt = null;
        if (conn.session.profile) p.profileId = conn.session.profile.id;
        conn.session.roomCode = code;
        conn.session.role = role;
        touch(room);
        send(conn, {
          type: 'room_rejoined', reqId: msg.reqId || null,
          code, role, room: publicRoom(room),
          matchId: room.match ? room.match.id : null,
          round: room.match ? room.match.round : null,
        });
        const other = opponentOf(room, role);
        if (other && other.conn) {
          send(other.conn, { type: 'opponent_reconnected', code, role, room: publicRoom(room) });
        }
        return;
      }
    }
    return sendError(conn, msg.reqId, 'reconnect_failed',
      'Reconectarea a eșuat. Token invalid sau expirat.',
      'Reconnect failed. Invalid or expired token.');
  },

  leave_room(conn, msg) {
    const room = currentRoom(conn);
    if (!room) return sendError(conn, msg.reqId, 'not_in_room', 'Nu ești într-o cameră.', 'You are not in a room.');
    const code = room.code;
    detachFromRoom(conn, { explicitLeave: true });
    send(conn, { type: 'room_left', reqId: msg.reqId || null, code });
  },

  ready(conn, msg) {
    const room = currentRoom(conn);
    if (!room) return sendError(conn, msg.reqId, 'not_in_room', 'Nu ești într-o cameră.', 'You are not in a room.');
    const player = room.players[conn.session.role];
    if (!player) return;
    player.ready = Boolean(msg.ready);
    touch(room);
    broadcastRoom(room, { type: 'room_updated', code: room.code, room: publicRoom(room) });
  },

  start_match(conn, msg) {
    const room = currentRoom(conn);
    if (!room) return sendError(conn, msg.reqId, 'not_in_room', 'Nu ești într-o cameră.', 'You are not in a room.');
    if (conn.session.role !== 'host') {
      return sendError(conn, msg.reqId, 'host_only', 'Doar gazda poate porni meciul.', 'Only the host can start the match.');
    }
    const { host, guest } = room.players;
    if (!host || !guest) {
      return sendError(conn, msg.reqId, 'waiting_opponent', 'Așteaptă adversarul să intre cu codul.', 'Wait for your opponent to join with the code.');
    }
    if (!host.connected || !guest.connected) {
      return sendError(conn, msg.reqId, 'opponent_offline', 'Adversarul e deconectat momentan.', 'Opponent is currently disconnected.');
    }
    if (!host.ready || !guest.ready) {
      return sendError(conn, msg.reqId, 'not_ready', 'Ambii jucători trebuie să apese READY.', 'Both players must press READY.');
    }
    if (room.state === 'fighting') {
      return sendError(conn, msg.reqId, 'already_fighting', 'Meciul e deja pornit.', 'Match already started.');
    }
    startMatch(room);
  },

  game_event(conn, msg) {
    const room = currentRoom(conn);
    if (!room || room.state !== 'fighting' || !room.match || room.match.finished) {
      return sendError(conn, msg.reqId, 'no_match', 'Nu e niciun meci pornit.', 'No match is running.');
    }
    const ev = validateGameEvent(msg.event);
    if (!ev) {
      return sendError(conn, msg.reqId, 'invalid_event', 'Eveniment de joc invalid.', 'Invalid game event.');
    }
    if (ev.kind === 'round_start' || ev.kind === 'round_end') room.match.round = ev.round;
    if (ev.kind === 'state' && ev.round) room.match.round = ev.round;
    touch(room);
    const other = opponentOf(room, conn.session.role);
    if (other && other.conn) {
      send(other.conn, {
        type: 'opponent_event',
        code: room.code,
        matchId: room.match.id,
        fromRole: conn.session.role,
        seq: ++room.match.seq,
        serverTime: now(),
        event: ev,
      });
    }
  },

  score_report(conn, msg) {
    const room = currentRoom(conn);
    if (!room || !room.match || room.match.finished) {
      return sendError(conn, msg.reqId, 'no_match', 'Nu e niciun meci pornit.', 'No match is running.');
    }
    const report = {
      round: Math.round(clampNum(msg.round, 1, 15, room.match.round)),
      myPoints: clampNum(msg.myPoints, 0, 100000, 0),
      opponentPoints: clampNum(msg.opponentPoints, 0, 100000, 0),
      myHealth: clampNum(msg.myHealth, 0, 1000, 100),
      opponentHealth: clampNum(msg.opponentHealth, 0, 1000, 100),
      at: now(),
    };
    room.match.scoreReports[conn.session.role] = report;
    room.match.round = report.round;
    touch(room);
    const other = opponentOf(room, conn.session.role);
    if (other && other.conn) {
      send(other.conn, { type: 'opponent_score', code: room.code, fromRole: conn.session.role, report });
    }
    send(conn, { type: 'score_received', reqId: msg.reqId || null, report });
  },

  match_result_report(conn, msg) {
    const room = currentRoom(conn);
    if (!room || !room.match || room.match.finished) {
      return sendError(conn, msg.reqId, 'no_match', 'Nu e niciun meci pornit.', 'No match is running.');
    }
    const winnerRole = ['host', 'guest', 'draw'].includes(msg.winnerRole) ? msg.winnerRole : null;
    const method = ['KO', 'TKO', 'decision', 'draw'].includes(msg.method) ? msg.method : null;
    if (!winnerRole || !method) {
      return sendError(conn, msg.reqId, 'invalid_result', 'Rezultat invalid.', 'Invalid result.');
    }
    if (winnerRole === 'draw' && method !== 'draw') {
      return sendError(conn, msg.reqId, 'invalid_result', 'Rezultat invalid.', 'Invalid result.');
    }
    const role = conn.session.role;
    room.match.reports[role] = { winnerRole, method, at: now() };
    touch(room);
    send(conn, { type: 'result_received', reqId: msg.reqId || null });
    const other = opponentOf(room, role);
    if (other && other.conn) {
      send(other.conn, { type: 'opponent_result_report', code: room.code, fromRole: role, winnerRole, method });
    }
    const hostReport = room.match.reports.host;
    const guestReport = room.match.reports.guest;
    if (hostReport && guestReport) {
      if (hostReport.winnerRole === guestReport.winnerRole) {
        // Agreed result. Method: prefer the winner-side report if methods differ.
        const agreedMethod = hostReport.method === guestReport.method
          ? hostReport.method
          : (hostReport.winnerRole === 'host' ? hostReport.method : guestReport.method);
        finishMatch(room, {
          winnerRole: hostReport.winnerRole === 'draw' ? null : hostReport.winnerRole,
          method: hostReport.winnerRole === 'draw' ? 'draw' : agreedMethod,
          reason: 'agreed',
        });
      } else {
        // Disagreement: server does NOT invent a winner; match not counted.
        room.match.finished = true;
        room.state = 'finished';
        store.recordResult({
          matchId: room.match.id, hostProfileId: null, guestProfileId: null,
          winnerProfileId: null, method: 'disputed',
        });
        broadcastRoom(room, {
          type: 'match_disputed', code: room.code, matchId: room.match.id,
          message: 'Rezultatele raportate nu coincid. Meciul nu contează la clasament.',
          messageEn: 'Reported results do not match. Match does not count for ranking.',
          room: publicRoom(room),
        });
      }
    }
  },

  rematch(conn, msg) {
    const room = currentRoom(conn);
    if (!room) return sendError(conn, msg.reqId, 'not_in_room', 'Nu ești într-o cameră.', 'You are not in a room.');
    if (room.state !== 'finished') {
      return sendError(conn, msg.reqId, 'match_not_finished', 'Meciul nu s-a terminat încă.', 'Match is not finished yet.');
    }
    const player = room.players[conn.session.role];
    const other = opponentOf(room, conn.session.role);
    if (!other) {
      return sendError(conn, msg.reqId, 'waiting_opponent', 'Adversarul a plecat.', 'Opponent has left.');
    }
    player.rematch = true;
    touch(room);
    broadcastRoom(room, {
      type: 'rematch_requested', code: room.code, fromRole: conn.session.role,
      hostRematch: Boolean(room.players.host && room.players.host.rematch),
      guestRematch: Boolean(room.players.guest && room.players.guest.rematch),
    });
    if (room.players.host && room.players.guest &&
        room.players.host.rematch && room.players.guest.rematch &&
        room.players.host.connected && room.players.guest.connected) {
      startMatch(room); // same room, same code, new matchId
    }
  },

  ranking_get(conn, msg) {
    send(conn, {
      type: 'ranking', reqId: msg.reqId || null,
      entries: store.ranking(clampNum(msg.limit ?? 50, 1, 200, 50)),
    });
  },

  club_create(conn, msg) {
    const profile = conn.session.profile;
    if (!profile) return sendError(conn, msg.reqId, 'no_profile', 'Înregistrează un profil mai întâi.', 'Register a profile first.');
    if (profile.clubId) return sendError(conn, msg.reqId, 'already_in_club', 'Ești deja într-un club. Ieși din club mai întâi.', 'You are already in a club. Leave it first.');
    const name = cleanStr(msg.name, 40);
    const tag = cleanStr(msg.tag, 6).toUpperCase();
    if (name.length < 3) return sendError(conn, msg.reqId, 'invalid_club', 'Numele clubului e prea scurt.', 'Club name is too short.');
    const exists = Object.values(store.data.clubs).some((c) => c.name.toLowerCase() === name.toLowerCase());
    if (exists) return sendError(conn, msg.reqId, 'club_exists', 'Există deja un club cu acest nume.', 'A club with this name already exists.');
    const club = store.createClub(profile, { name, tag: tag || name.slice(0, 4).toUpperCase() });
    send(conn, { type: 'club_created', reqId: msg.reqId || null, club: store.publicClub(club), profile: store.publicProfile(profile) });
  },

  club_list(conn, msg) {
    send(conn, { type: 'clubs', reqId: msg.reqId || null, clubs: store.listClubs(clampNum(msg.limit ?? 50, 1, 200, 50)) });
  },

  club_join(conn, msg) {
    const profile = conn.session.profile;
    if (!profile) return sendError(conn, msg.reqId, 'no_profile', 'Înregistrează un profil mai întâi.', 'Register a profile first.');
    if (profile.clubId) return sendError(conn, msg.reqId, 'already_in_club', 'Ești deja într-un club. Ieși din club mai întâi.', 'You are already in a club. Leave it first.');
    const club = store.data.clubs[cleanStr(msg.clubId, 60)];
    if (!club) return sendError(conn, msg.reqId, 'club_not_found', 'Clubul nu există.', 'Club does not exist.');
    club.memberIds.push(profile.id);
    profile.clubId = club.id;
    store.save();
    send(conn, { type: 'club_joined', reqId: msg.reqId || null, club: store.publicClub(club), profile: store.publicProfile(profile) });
  },

  club_leave(conn, msg) {
    const profile = conn.session.profile;
    if (!profile || !profile.clubId) return sendError(conn, msg.reqId, 'not_in_club', 'Nu ești într-un club.', 'You are not in a club.');
    const club = store.data.clubs[profile.clubId];
    if (club) {
      club.memberIds = club.memberIds.filter((id) => id !== profile.id);
      if (club.memberIds.length === 0) delete store.data.clubs[club.id];
      else if (club.ownerId === profile.id) club.ownerId = club.memberIds[0];
    }
    profile.clubId = null;
    store.save();
    send(conn, { type: 'club_left', reqId: msg.reqId || null, profile: store.publicProfile(profile) });
  },

  club_get(conn, msg) {
    const club = store.data.clubs[cleanStr(msg.clubId, 60)];
    if (!club) return sendError(conn, msg.reqId, 'club_not_found', 'Clubul nu există.', 'Club does not exist.');
    send(conn, { type: 'club', reqId: msg.reqId || null, club: store.publicClub(club) });
  },

  ping(conn, msg) {
    send(conn, { type: 'pong', reqId: msg.reqId || null, t: msg.t || null, serverTime: now() });
  },
};

// ---------------------------------------------------------------- HTTP server
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}
function jsonRes(res, status, obj) {
  cors(res);
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

const httpServer = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); res.end(); return; }
  if (req.method !== 'GET') return jsonRes(res, 405, { error: 'method_not_allowed' });
  if (url.pathname === '/health') {
    return jsonRes(res, 200, {
      ok: true, service: 'boxing-champions-3d-online', version: 1,
      rooms: rooms.size, connections: connections.size,
      uptimeSec: Math.round(process.uptime()), serverTime: now(),
    });
  }
  if (url.pathname === '/ranking') {
    return jsonRes(res, 200, { entries: store.ranking(clampNum(url.searchParams.get('limit') ?? 50, 1, 200, 50)) });
  }
  if (url.pathname === '/clubs') {
    return jsonRes(res, 200, { clubs: store.listClubs(clampNum(url.searchParams.get('limit') ?? 50, 1, 200, 50)) });
  }
  if (url.pathname === '/') {
    return jsonRes(res, 200, {
      service: 'boxing-champions-3d-online', version: 1,
      websocket: 'connect with ws:// or wss:// to this same host/port',
      endpoints: ['/health', '/ranking', '/clubs'],
    });
  }
  return jsonRes(res, 404, { error: 'not_found' });
});

attachWebSocket(httpServer, (conn) => {
  conn.session = { id: newId('s'), profile: null, roomCode: null, role: null };
  conn._msgTimes = [];
  connections.add(conn);

  conn.on('message', (text) => {
    if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE_BYTES) {
      return sendError(conn, null, 'message_too_big', 'Mesaj prea mare.', 'Message too big.');
    }
    // Simple rate limit: sliding 1s window.
    const t = now();
    conn._msgTimes = conn._msgTimes.filter((x) => t - x < 1000);
    conn._msgTimes.push(t);
    if (conn._msgTimes.length > MAX_MSGS_PER_SEC) {
      return sendError(conn, null, 'rate_limited', 'Prea multe mesaje. Mai încet.', 'Too many messages. Slow down.');
    }
    let msg;
    try { msg = JSON.parse(text); } catch {
      return sendError(conn, null, 'invalid_json', 'Mesaj invalid (JSON).', 'Invalid message (JSON).');
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      return sendError(conn, null, 'invalid_message', 'Mesaj invalid.', 'Invalid message.');
    }
    const handler = handlers[msg.type];
    if (!handler) {
      return sendError(conn, msg.reqId, 'unknown_type', 'Tip de mesaj necunoscut.', 'Unknown message type.');
    }
    try {
      handler(conn, msg);
    } catch (err) {
      console.error('[server] handler error', msg.type, err && err.message);
      sendError(conn, msg.reqId, 'server_error', 'Eroare de server.', 'Server error.');
    }
  });

  conn.on('close', () => {
    connections.delete(conn);
    detachFromRoom(conn, { explicitLeave: false });
  });
});

// Heartbeat: drop dead connections (their room slot enters grace period).
const heartbeat = setInterval(() => {
  for (const conn of connections) {
    if (conn.isAlive === false) { conn.terminate(); continue; }
    conn.isAlive = false;
    conn.ping();
  }
}, 30000);
heartbeat.unref();

// Expire inactive lobby/finished rooms.
const sweeper = setInterval(() => {
  const t = now();
  for (const room of [...rooms.values()]) {
    const anyoneConnected = [room.players.host, room.players.guest].some((p) => p && p.connected);
    if (!anyoneConnected && t - room.lastActivityAt > GRACE_MS + 5000) {
      closeRoom(room, 'expired');
    } else if (room.state !== 'fighting' && t - room.lastActivityAt > ROOM_TTL_MS) {
      broadcastRoom(room, {
        type: 'room_closed', code: room.code, reason: 'expired',
        message: 'Camera a expirat din inactivitate.',
      });
      closeRoom(room, null);
    }
  }
}, 30000);
sweeper.unref();

function shutdown() {
  try { store.saveNow(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

httpServer.listen(PORT, HOST, () => {
  console.log(`[boxing-online] listening on http://${HOST}:${PORT} (ws on same port)`);
  console.log(`[boxing-online] health: http://${HOST}:${PORT}/health  data: ${DATA_FILE}`);
});

module.exports = { httpServer, rooms, store };
