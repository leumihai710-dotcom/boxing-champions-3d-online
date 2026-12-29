# BOXING CHAMPIONS 3D — Server online (v1)

Server real pentru: **Online Fight cu cod** (cameră 1v1), **World Ranking** și
**Clubs**. Scris în Node.js, **fără nicio dependență externă** (WebSocket
implementat pe modulele native Node) — nu trebuie `npm install`.

> ⚠️ **Cinstit, de la început:** acest server rulat local (pe acest calculator)
> NU este o adresă publică permanentă pentru telefoane. Pentru online public
> mai trebuie, în ordine:
> 1. un cont de găzduire (hosting) unde serverul rulează permanent;
> 2. adresa publică `wss://...` primită de la găzduire;
> 3. legarea adresei în joc (secțiunile Online / Ranking / Clubs, acum marcate
>    INACTIVE – SERVER REQUIRED);
> 4. test pe două telefoane reale.
>
> Până atunci, serverul e gata și testat local, dar jocul nu e încă legat de el.

---

## 1. Pornire locală

Cerință: Node.js ≥ 18 (testele cer Node ≥ 22, pentru clientul WebSocket global).

```bash
cd boxing-champions-3d/server
npm start            # pornește pe http://0.0.0.0:8080 (WebSocket pe același port)
npm test             # teste automate: 2-3 clienți simulați, meci complet
```

Verificare rapidă: deschide `http://localhost:8080/health` →
`{"ok":true,"service":"boxing-champions-3d-online",...}`

### Variabile de mediu

| Variabilă | Implicit | Ce face |
|---|---|---|
| `PORT` | `8080` | Portul HTTP + WebSocket (același port) |
| `HOST` | `0.0.0.0` | Interfața de ascultare |
| `DATA_FILE` | `./data/store.json` | Fișierul cu profiluri/cluburi/clasament |
| `RECONNECT_GRACE_MS` | `60000` | Timp de reconectare după deconectare (ms) |
| `ROOM_TTL_MS` | `1800000` | Expirare cameră inactivă în lobby/terminată (30 min) |

Exemplu: `PORT=9000 npm start`

## 2. Găzduire (hosting) — cum devine public

Orice serviciu care rulează Node.js permanent merge (ex.: Render, Railway,
Fly.io, un VPS mic). Pașii generali:

1. Urcă folderul `server/` la găzduire (git sau upload).
2. Comanda de pornire: `npm start` (sau `node server.js`).
3. Găzduirea setează de obicei singură variabila `PORT` — serverul o citește.
4. **Disc persistent:** pune `DATA_FILE` pe un volum persistent (ex.
   `/data/store.json`), altfel profilurile/clasamentul se pierd la restart
   pe găzduirile cu disc temporar.
5. Adresa publică va arăta ca `https://nume-server.exemplu.com` pentru HTTP și
   **`wss://nume-server.exemplu.com`** pentru WebSocket (același host; `wss`
   = WebSocket securizat, obligatoriu când jocul e servit prin HTTPS).
6. **Adresa care trebuie pusă în joc** este exact acel `wss://...`
   (o singură constantă în codul jocului, ex. `ONLINE_SERVER_URL`).

Nu există găzduire „permanentă gratuită garantată" promisă aici: planurile
gratuite pot adormi serverul când nu e folosit (prima conectare durează) sau
pot șterge discul. Pentru clasament serios: plan cu disc persistent + backup
periodic al fișierului `store.json`.

## 3. Cum funcționează (pe scurt)

- **Cameră cu cod:** gazda apasă CREATE ROOM → primește cod lizibil, ex.
  `LION-4829` (cuvânt + 4 cifre 2–9, fără 0/1 ca să nu se confunde).
  Invitatul scrie codul → intră. Max 2 jucători. Ambii apasă READY, gazda
  pornește meciul. După meci, ambii apasă REMATCH → meci nou în **aceeași
  cameră, același cod**.
- **Meci:** serverul transmite (relay) evenimentele între cei doi: mișcare,
  lovituri, blocaj/eschivă, stare (sănătate/stamină/puncte/rundă/cronometru),
  knockdown/numărătoare. Serverul validează tipurile și valorile, dar **nu
  inventează rezultate**.
- **Rezultat:** la final, **ambii** clienți raportează rezultatul. Dacă
  rapoartele coincid → meci încheiat și contorizat. Dacă diferă →
  `match_disputed`, meciul NU contează la clasament. Dacă unul pleacă /
  nu se reconectează la timp → celălalt câștigă prin abandon (`forfeit`).
- **Deconectare:** locul în cameră e păstrat 60 s (grace). Reconectarea se
  face cu `sessionToken`-ul primit la creare/intrare. Adversarul e anunțat.
- **Profiluri:** înregistrare simplă (nume/poreclă/țară), fără parolă:
  serverul dă un token o singură dată, jocul îl salvează pe telefon; pe disc
  se păstrează doar hash-ul SHA-256 al tokenului.
- **Clasament:** doar din meciuri online încheiate, între doi jucători cu
  profiluri distincte. Gol la început — fără nume inventate.
  Puncte: victorie 10, bonus KO/TKO +5, egal 3 fiecare, înfrângere 1.
- **Cluburi:** creare/listare/intrare/ieșire; un jucător = un club; punctele
  clubului = suma punctelor membrilor.

## 4. Protocolul mesajelor (client ↔ server)

Transport: WebSocket, mesaje JSON text, max 8 KB/mesaj, max 120 mesaje/sec
per conexiune. Clientul poate trimite `reqId` (orice valoare); răspunsurile
directe îl includ înapoi. Erorile vin ca
`{"type":"error","reqId":...,"code":"...","message":"(română)","messageEn":"(english)"}`.

### HTTP (GET, CORS deschis)

| Endpoint | Răspuns |
|---|---|
| `/health` | `{ok, service, version, rooms, connections, uptimeSec, serverTime}` |
| `/ranking?limit=50` | `{entries:[{rank,id,name,nickname,country,wins,losses,kos,draws,points,clubId,clubName,clubTag}]}` |
| `/clubs?limit=50` | `{clubs:[{id,name,tag,ownerId,memberCount,points,createdAt}]}` |
| `/` | informații despre serviciu |

### Client → Server (WebSocket)

| `type` | Câmpuri | Răspuns / efect |
|---|---|---|
| `hello` | `profileId?`, `profileToken?` | `welcome {playerId, profile\|null, serverTime, version}` |
| `profile_register` | `name`, `nickname`, `country` | `profile_created {profile, profileToken}` (token o singură dată!) |
| `profile_update` | `name?`, `nickname?`, `country?` | `profile_updated {profile}` |
| `create_room` | `name?`, `nickname?`, `country?`, `boxer?` | `room_created {code, role:"host", sessionToken, room}` |
| `join_room` | `code`, `name?`, `nickname?`, `country?`, `boxer?` | `room_joined {code, role:"guest", sessionToken, room}` |
| `reconnect` | `code`, `sessionToken` | `room_rejoined {code, role, room, matchId, round}` |
| `leave_room` | — | `room_left {code}` |
| `ready` | `ready: true/false` | `room_updated` la ambii |
| `start_match` | — (doar gazda, ambii READY) | `match_started {code, matchId, startedAt, room}` la ambii |
| `game_event` | `event:{kind, ...}` (vezi mai jos) | adversarul primește `opponent_event` |
| `score_report` | `round, myPoints, opponentPoints, myHealth, opponentHealth` | `score_received`; adversarul primește `opponent_score` |
| `match_result_report` | `winnerRole:"host"\|"guest"\|"draw"`, `method:"KO"\|"TKO"\|"decision"\|"draw"` | `result_received`; la acord → `match_finished` la ambii |
| `rematch` | — (după meci terminat; ambii) | `rematch_requested` la ambii; la ambii → `match_started` nou |
| `ranking_get` | `limit?` | `ranking {entries}` |
| `club_create` | `name`, `tag?` (cere profil) | `club_created {club, profile}` |
| `club_list` | `limit?` | `clubs {clubs}` |
| `club_join` | `clubId` (cere profil) | `club_joined {club, profile}` |
| `club_leave` | — | `club_left {profile}` |
| `club_get` | `clubId` | `club {club}` (cu membri) |
| `ping` | `t?` | `pong {t, serverTime}` |

`room` = `{code, state:"lobby"|"fighting"|"finished", host, guest, matchId, round}`,
unde `host`/`guest` = `{role, name, nickname, country, boxer, profileId, ready, connected}` sau `null`.

### Evenimente de joc (`game_event.event`)

| `kind` | Câmpuri |
|---|---|
| `move` | `x` (-20..20), `z` (-20..20), `rotY`, `anim?` |
| `punch` | `punchType: "jab"\|"cross"\|"hook"\|"uppercut"\|"body"`, `hand:"left"\|"right"`, `power` 0–100, `hit?` |
| `block` | `active: bool` |
| `dodge` | `active: bool`, `direction:"left"\|"right"\|"back"` |
| `state` | `health`, `stamina`, `points`, `round`, `timer` |
| `knockdown` | `who:"self"\|"opponent"` |
| `count` | `count` 0–10 |
| `round_start` / `round_end` | `round` |
| `emote` | `emote` (text scurt) |

Adversarul primește:
`{type:"opponent_event", code, matchId, fromRole, seq, serverTime, event}`.
Valorile numerice sunt limitate (clamp) pe server; tipurile necunoscute sunt
respinse cu eroare `invalid_event`.

### Server → Client (notificări)

| `type` | Când |
|---|---|
| `room_updated {code, room}` | a intrat/ieșit cineva, READY schimbat, gazdă nouă |
| `match_started {code, matchId, startedAt, room}` | meci pornit (inclusiv rematch) |
| `opponent_event {...}` | eveniment de joc de la adversar |
| `opponent_score {fromRole, report}` | adversarul a raportat scorul |
| `opponent_result_report {fromRole, winnerRole, method}` | adversarul a raportat rezultatul |
| `match_finished {winnerRole\|null, method, reason, countedForRanking, hostProfile, guestProfile, room}` | rezultat stabilit (`method`: KO/TKO/decision/draw/forfeit) |
| `match_disputed {message, room}` | rapoartele diferă; necontorizat |
| `rematch_requested {fromRole, hostRematch, guestRematch}` | cineva vrea revanșă |
| `opponent_disconnected {role, graceMs, message}` | adversarul a căzut; poate reveni |
| `opponent_reconnected {role, room}` | adversarul a revenit |
| `opponent_left {role, message}` | grace expirat, adversarul nu a revenit |
| `room_closed {code, reason}` | cameră închisă/expirată |
| `error {code, message, messageEn}` | orice eroare (coduri: `room_not_found`, `room_full`, `match_in_progress`, `not_ready`, `host_only`, `waiting_opponent`, `opponent_offline`, `reconnect_failed`, `too_many_attempts`, `invalid_event`, `invalid_result`, `no_match`, `not_in_room`, `no_profile`, `already_in_club`, `club_not_found`, `club_exists`, `invalid_club`, `invalid_profile`, `bad_profile_token`, `rate_limited`, `message_too_big`, `invalid_json`, `unknown_type`, `server_error` etc.) |

### Exemplu minim de client (pentru legarea în joc)

```js
const ws = new WebSocket('wss://ADRESA-PUBLICA-A-SERVERULUI');
ws.onopen = () => {
  // dacă există profil salvat pe telefon:
  ws.send(JSON.stringify({ type: 'hello', profileId, profileToken }));
};
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.type === 'room_created') showCode(msg.code);        // ex. LION-4829
  if (msg.type === 'match_started') startOnlineMatch(msg);
  if (msg.type === 'opponent_event') applyOpponentEvent(msg.event);
  if (msg.type === 'error') showMessage(msg.message);         // mesaj în română
};
// CREATE ROOM:  ws.send(JSON.stringify({type:'create_room', nickname, country, boxer}));
// JOIN ROOM:    ws.send(JSON.stringify({type:'join_room', code, nickname, country, boxer}));
// READY:        ws.send(JSON.stringify({type:'ready', ready:true}));
// START (host): ws.send(JSON.stringify({type:'start_match'}));
// Lovitură:     ws.send(JSON.stringify({type:'game_event', event:{kind:'punch', punchType:'jab', hand:'left', power:60}}));
```

Salvează pe telefon (localStorage): `profileId`, `profileToken` (după
înregistrare) și, cât ești într-o cameră, `code` + `sessionToken` (pentru
reconectare după căderea conexiunii).

## 5. Securitate (v1)

- Validare pe toate intrările; lungimi maxime; valori numerice limitate.
- Mesaje max 8 KB; max 120 mesaje/sec/ conexiune; max 10 coduri greșite/minut/IP.
- Coduri de cameră aleatorii (16 cuvinte × 8⁴ combinații) + limită de încercări.
- Fără parole. Tokenuri aleatorii de 32 octeți, păstrate doar hash-uite (SHA-256).
- Fără `eval`, fără date sensibile în loguri (nu se loghează tokenuri/coduri).
- Camerele inactive expiră; conexiunile moarte sunt tăiate (heartbeat 30 s).

## 6. Limite cinstite v1

- **Un singur proces, o singură instanță.** Suficient pentru început; la mulți
  jucători simultan trebuie scalare (mai multe instanțe + bază de date reală).
- **Stocare într-un fișier JSON** (scriere atomică). Simplu și sigur la volum
  mic; nu e bază de date pentru mii de scrieri/secundă.
- **Arbitraj minim:** serverul nu simulează meciul. Rezultatul contează doar
  când ambii raportează la fel (sau abandon). Un client modificat ar putea
  minți în evenimente — anti-cheat serios (simulare pe server) e o etapă
  ulterioară, separată.
- **Fără conturi cu parolă/email:** profilul e legat de tokenul de pe telefon.
  Dacă tokenul se pierde, profilul nu poate fi recuperat în v1.
- **Latența** depinde de unde e găzduit serverul față de jucători.
- Meciurile fără profil la ambii jucători se joacă normal, dar **nu contează**
  la clasament.

## 7. Fișiere

```
server/
  server.js          serverul (HTTP + WebSocket + reguli camere/meciuri)
  lib/websocket.js   WebSocket RFC 6455 pe module native Node
  lib/store.js       profiluri/cluburi/clasament, JSON cu scriere atomică
  test/test.js       teste automate (npm test)
  data/store.json    creat la rulare (date reale; nu se urcă în git)
  package.json       fără dependențe; npm start / npm test
  README.md          acest fișier
```
