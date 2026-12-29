'use strict';
/*
 * Persistent store: single JSON file, atomic writes (tmp + rename),
 * debounced. Holds profiles, clubs and finished-match history.
 * No passwords: profiles use a random token, stored only as SHA-256 hash.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}
function newId(prefix) {
  return prefix + '_' + crypto.randomBytes(9).toString('hex');
}
function newToken() {
  return crypto.randomBytes(32).toString('hex');
}

class Store {
  constructor(file) {
    this.file = file;
    this.data = { profiles: {}, clubs: {}, matches: [] };
    this._timer = null;
    this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.data.profiles = parsed.profiles || {};
        this.data.clubs = parsed.clubs || {};
        this.data.matches = Array.isArray(parsed.matches) ? parsed.matches : [];
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        // Corrupt file: keep a backup copy, start empty rather than crash.
        try { fs.renameSync(this.file, this.file + '.corrupt-' + Date.now()); } catch { /* ignore */ }
        console.error('[store] data file unreadable, moved aside, starting empty');
      }
    }
  }

  save() {
    if (this._timer) return;
    this._timer = setTimeout(() => { this._timer = null; this.saveNow(); }, 150);
    if (this._timer.unref) this._timer.unref();
  }

  saveNow() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file); // atomic on same filesystem
  }

  // ---- profiles ----
  createProfile({ name, nickname, country }) {
    const id = newId('p');
    const token = newToken();
    const profile = {
      id, name, nickname, country,
      tokenHash: hashToken(token),
      wins: 0, losses: 0, kos: 0, draws: 0, points: 0,
      clubId: null,
      createdAt: new Date().toISOString(),
    };
    this.data.profiles[id] = profile;
    this.save();
    return { profile, token };
  }

  verifyProfile(id, token) {
    const p = this.data.profiles[id];
    if (!p || !token) return null;
    const a = Buffer.from(p.tokenHash, 'hex');
    const b = Buffer.from(hashToken(token), 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return p;
  }

  getProfile(id) { return this.data.profiles[id] || null; }

  publicProfile(p) {
    if (!p) return null;
    const club = p.clubId ? this.data.clubs[p.clubId] : null;
    return {
      id: p.id, name: p.name, nickname: p.nickname, country: p.country,
      wins: p.wins, losses: p.losses, kos: p.kos, draws: p.draws, points: p.points,
      clubId: p.clubId || null,
      clubName: club ? club.name : null,
      clubTag: club ? club.tag : null,
    };
  }

  ranking(limit = 50) {
    return Object.values(this.data.profiles)
      .filter((p) => (p.wins + p.losses + p.draws) > 0)
      .sort((a, b) => b.points - a.points || b.wins - a.wins || b.kos - a.kos || a.losses - b.losses)
      .slice(0, Math.max(1, Math.min(200, limit)))
      .map((p, i) => ({ rank: i + 1, ...this.publicProfile(p) }));
  }

  recordResult({ matchId, hostProfileId, guestProfileId, winnerProfileId, method }) {
    // winnerProfileId: profile id or null for draw. Points: win 10, KO/TKO bonus 5, draw 3 each, loss 1.
    const host = hostProfileId ? this.getProfile(hostProfileId) : null;
    const guest = guestProfileId ? this.getProfile(guestProfileId) : null;
    const isKO = method === 'KO' || method === 'TKO';
    for (const p of [host, guest]) {
      if (!p) continue;
      if (!winnerProfileId) { p.draws++; p.points += 3; }
      else if (p.id === winnerProfileId) { p.wins++; p.points += 10 + (isKO ? 5 : 0); if (isKO) p.kos++; }
      else { p.losses++; p.points += 1; }
    }
    this.data.matches.push({
      matchId, hostProfileId: hostProfileId || null, guestProfileId: guestProfileId || null,
      winnerProfileId: winnerProfileId || null, method,
      countedForRanking: Boolean(host && guest && host.id !== guest.id),
      at: new Date().toISOString(),
    });
    if (this.data.matches.length > 1000) this.data.matches = this.data.matches.slice(-1000);
    this.save();
    return { host, guest };
  }

  // ---- clubs ----
  createClub(owner, { name, tag }) {
    const id = newId('c');
    const club = { id, name, tag, ownerId: owner.id, memberIds: [owner.id], createdAt: new Date().toISOString() };
    this.data.clubs[id] = club;
    owner.clubId = id;
    this.save();
    return club;
  }

  publicClub(club) {
    const members = club.memberIds
      .map((id) => this.getProfile(id))
      .filter(Boolean)
      .map((p) => this.publicProfile(p));
    const points = members.reduce((s, m) => s + m.points, 0);
    return {
      id: club.id, name: club.name, tag: club.tag, ownerId: club.ownerId,
      memberCount: members.length, points, members,
      createdAt: club.createdAt,
    };
  }

  listClubs(limit = 50) {
    return Object.values(this.data.clubs)
      .map((c) => this.publicClub(c))
      .sort((a, b) => b.points - a.points || b.memberCount - a.memberCount)
      .slice(0, Math.max(1, Math.min(200, limit)))
      .map(({ members, ...rest }) => rest); // list without member detail
  }
}

module.exports = { Store, hashToken, newId, newToken };
