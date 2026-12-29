'use strict';
/*
 * Minimal RFC 6455 WebSocket server (text frames), zero dependencies.
 * Supports: handshake, masked client frames, fragmentation assembly,
 * ping/pong, close. Binary frames are rejected (protocol is JSON text).
 */
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 64 * 1024; // hard cap per assembled message

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode; // FIN + opcode
  return Buffer.concat([header, payload]);
}

class WSConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this.remoteAddress = (req.socket && req.socket.remoteAddress) || 'unknown';
    this.isAlive = true;
    this.closed = false;
    this._buf = Buffer.alloc(0);
    this._fragOpcode = null;
    this._fragParts = [];
    this._fragSize = 0;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._emitClose());
    socket.on('error', () => this._emitClose());
    socket.setNoDelay(true);
  }

  _emitClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  send(text) {
    if (this.closed || this.socket.destroyed) return false;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(String(text), 'utf8')));
      return true;
    } catch {
      this.terminate();
      return false;
    }
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    try { this.socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch { this.terminate(); }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    try {
      const r = Buffer.from(String(reason).slice(0, 100), 'utf8');
      const payload = Buffer.alloc(2 + r.length);
      payload.writeUInt16BE(code, 0);
      r.copy(payload, 2);
      this.socket.write(encodeFrame(0x8, payload));
      this.socket.end();
    } catch { /* ignore */ }
    // Give the close frame a moment, then force-close.
    setTimeout(() => this.terminate(), 250).unref();
    this._emitClose();
  }

  terminate() {
    try { this.socket.destroy(); } catch { /* ignore */ }
    this._emitClose();
  }

  _onData(chunk) {
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;
    // Parse as many complete frames as available.
    for (;;) {
      const frame = this._parseFrame();
      if (!frame) return; // need more data (or connection closed)
      if (!this._handleFrame(frame)) return;
    }
  }

  _parseFrame() {
    const buf = this._buf;
    if (buf.length < 2) return null;
    const b0 = buf[0];
    const b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < offset + 2) return null;
      len = buf.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (buf.length < offset + 8) return null;
      const big = buf.readBigUInt64BE(offset);
      offset += 8;
      if (big > BigInt(MAX_PAYLOAD)) { this.close(1009, 'message too big'); return null; }
      len = Number(big);
    }
    if (len > MAX_PAYLOAD) { this.close(1009, 'message too big'); return null; }
    if (!masked) { this.close(1002, 'client frames must be masked'); return null; }
    if (buf.length < offset + 4 + len) return null;
    const mask = buf.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = buf[offset + i] ^ mask[i % 4];
    this._buf = buf.subarray(offset + len);
    return { fin, opcode, payload };
  }

  _handleFrame({ fin, opcode, payload }) {
    switch (opcode) {
      case 0x8: // close
        this.close(1000, '');
        return false;
      case 0x9: // ping -> pong
        if (!this.socket.destroyed) {
          try { this.socket.write(encodeFrame(0xa, payload)); } catch { this.terminate(); }
        }
        return true;
      case 0xa: // pong
        this.isAlive = true;
        return true;
      case 0x1: // text
      case 0x2: // binary (rejected below after assembly check)
        if (this._fragOpcode !== null) { this.close(1002, 'unexpected data frame'); return false; }
        if (opcode === 0x2) { this.close(1003, 'text only'); return false; }
        if (fin) { this.emit('message', payload.toString('utf8')); return true; }
        this._fragOpcode = opcode;
        this._fragParts = [payload];
        this._fragSize = payload.length;
        return true;
      case 0x0: // continuation
        if (this._fragOpcode === null) { this.close(1002, 'unexpected continuation'); return false; }
        this._fragParts.push(payload);
        this._fragSize += payload.length;
        if (this._fragSize > MAX_PAYLOAD) { this.close(1009, 'message too big'); return false; }
        if (fin) {
          const full = Buffer.concat(this._fragParts);
          this._fragOpcode = null;
          this._fragParts = [];
          this._fragSize = 0;
          this.emit('message', full.toString('utf8'));
        }
        return true;
      default:
        this.close(1002, 'unknown opcode');
        return false;
    }
  }
}

/** Attach WebSocket upgrade handling to an http.Server. onConnection(conn, req) */
function attachWebSocket(httpServer, onConnection) {
  httpServer.on('upgrade', (req, socket, head) => {
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (upgrade !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n` +
      '\r\n'
    );
    const conn = new WSConnection(socket, req);
    if (head && head.length) conn._onData(head);
    onConnection(conn, req);
  });
}

module.exports = { attachWebSocket, WSConnection, MAX_PAYLOAD };
