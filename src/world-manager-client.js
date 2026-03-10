/**
 * Browser client for world-manager: WebSocket, binary protocol (DataView),
 * REGISTER handling, 60Hz TRANSFORM send, SNAPSHOTS decode.
 * Protocol: REGISTER 0x01, TRANSFORM 0x02 (28 bytes), SNAPSHOTS 0x03 (count + [id, 28 bytes] per entry).
 */

export const MSG = {
  REGISTER: 0x01,
  TRANSFORM: 0x02,
  SNAPSHOTS: 0x03,
  REGISTER_NPC: 0x0a,
  REGISTER_NPC_OK: 0x0b,
  NPC_TRANSFORM: 0x0c,
  UNREGISTER_NPC: 0x0d,
};

export const TRANSFORM_PAYLOAD_BYTES = 28;
export const SNAPSHOT_ENTRY_BYTES = 4 + 1 + TRANSFORM_PAYLOAD_BYTES; // id + isNpc (u8) + transform

/**
 * Encode transform into existing ArrayBuffer at offset (1 + 28 bytes for full TRANSFORM message).
 * @param {DataView} view - view over buffer (buffer must be at least offset + 29 bytes)
 * @param {number} offset - byte offset (0 = write type at 0, then 7 floats at 1..29)
 * @param {{ px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number }} t
 */
export function encodeTransform(view, offset, t) {
  view.setUint8(offset, MSG.TRANSFORM);
  encodeTransformPayload(view, offset + 1, t);
}

/**
 * Write 28-byte transform payload at offset (no message type byte).
 */
export function encodeTransformPayload(view, offset, t) {
  view.setFloat32(offset, t.px, true);
  view.setFloat32(offset + 4, t.py, true);
  view.setFloat32(offset + 8, t.pz, true);
  view.setFloat32(offset + 12, t.qx, true);
  view.setFloat32(offset + 16, t.qy, true);
  view.setFloat32(offset + 20, t.qz, true);
  view.setFloat32(offset + 24, t.qw, true);
}

/**
 * Decode one transform from buffer at offset (28 bytes).
 * @param {DataView} view
 * @param {number} offset
 * @returns {{ px, py, pz, qx, qy, qz, qw }}
 */
export function decodeTransform(view, offset) {
  return {
    px: view.getFloat32(offset, true),
    py: view.getFloat32(offset + 4, true),
    pz: view.getFloat32(offset + 8, true),
    qx: view.getFloat32(offset + 12, true),
    qy: view.getFloat32(offset + 16, true),
    qz: view.getFloat32(offset + 20, true),
    qw: view.getFloat32(offset + 24, true),
  };
}

/**
 * @param {string} url - e.g. 'ws://localhost:8765'
 * @param {object} callbacks
 * @param {(id: number) => void} [callbacks.onRegister]
 * @param {(npcId: number) => void} [callbacks.onRegisterNpc]
 * @param {(snapshots: Array<{ id: number, transform: { px, py, pz, qx, qy, qz, qw } }>) => void} [callbacks.onSnapshots]
 * @param {() => void} [callbacks.onClose]
 * @returns {{ ws, myId, sendTransform, sendRegisterNpc, sendNpcTransform, sendUnregisterNpc, startSendingAt60Hz, stopSending }}
 */
export function createWorldManagerClient(url, callbacks = {}) {
  const ws = new WebSocket(url);
  let myId = null;
  let sendIntervalId = null;

  ws.binaryType = 'arraybuffer';

  ws.onmessage = (event) => {
    const data = event.data;
    if (!(data instanceof ArrayBuffer) || data.byteLength < 1) return;
    const view = new DataView(data);
    const type = view.getUint8(0);
    if (type === MSG.REGISTER && data.byteLength >= 5) {
      myId = view.getUint32(1, true);
      callbacks.onRegister?.(myId);
      return;
    }
    if (type === MSG.REGISTER_NPC_OK && data.byteLength >= 5) {
      const npcId = view.getUint32(1, true);
      callbacks.onRegisterNpc?.(npcId);
      return;
    }
    if (type === MSG.SNAPSHOTS && data.byteLength >= 5) {
      const count = view.getUint32(1, true);
      const snapshots = [];
      if (count === 0) {
        callbacks.onSnapshots?.(snapshots);
        return;
      }
      const payloadBytes = data.byteLength - 5;
      const entrySize = Math.floor(payloadBytes / count);
      const hasIsNpc = entrySize >= 4 + 1 + TRANSFORM_PAYLOAD_BYTES;
      let off = 5;
      for (let i = 0; i < count; i++) {
        const id = view.getUint32(off, true);
        let isNpc = false;
        let transformOffset = off + 4;
        if (hasIsNpc) {
          isNpc = view.getUint8(off + 4) !== 0;
          transformOffset = off + 5;
        }
        const transform = decodeTransform(view, transformOffset);
        snapshots.push({ id, transform, isNpc });
        off += entrySize;
      }
      callbacks.onSnapshots?.(snapshots);
    }
  };

  function sendTransform(t) {
    if (ws.readyState !== WebSocket.OPEN || myId == null) return;
    const buf = new ArrayBuffer(1 + TRANSFORM_PAYLOAD_BYTES);
    const view = new DataView(buf);
    encodeTransform(view, 0, t);
    ws.send(buf);
  }

  function sendRegisterNpc() {
    if (ws.readyState !== WebSocket.OPEN) return;
    const buf = new ArrayBuffer(1);
    new DataView(buf).setUint8(0, MSG.REGISTER_NPC);
    ws.send(buf);
  }

  function sendNpcTransform(npcId, t) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const buf = new ArrayBuffer(1 + 4 + TRANSFORM_PAYLOAD_BYTES);
    const view = new DataView(buf);
    view.setUint8(0, MSG.NPC_TRANSFORM);
    view.setUint32(1, npcId, true);
    encodeTransformPayload(view, 5, t);
    ws.send(buf);
  }

  function sendUnregisterNpc(npcId) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const buf = new ArrayBuffer(1 + 4);
    const view = new DataView(buf);
    view.setUint8(0, MSG.UNREGISTER_NPC);
    view.setUint32(1, npcId, true);
    ws.send(buf);
  }

  /**
   * Start sending player transform and NPC transforms at 60Hz.
   * @param {() => { px, py, pz, qx, qy, qz, qw }} getPlayerTransform
   * @param {() => Array<{ npcId: number, transform: { px, py, pz, qx, qy, qz, qw } }>} [getNpcTransforms]
   */
  function startSendingAt60Hz(getPlayerTransform, getNpcTransforms) {
    if (sendIntervalId) clearInterval(sendIntervalId);
    sendIntervalId = setInterval(() => {
      sendTransform(getPlayerTransform());
      const list = getNpcTransforms?.() ?? [];
      for (const { npcId, transform } of list) {
        sendNpcTransform(npcId, transform);
      }
    }, 1000 / 60);
  }

  function stopSending() {
    if (sendIntervalId) clearInterval(sendIntervalId);
    sendIntervalId = null;
  }

  const client = {
    ws,
    get myId() {
      return myId;
    },
    sendTransform,
    sendRegisterNpc,
    sendNpcTransform,
    sendUnregisterNpc,
    startSendingAt60Hz,
    stopSending,
  };

  ws.onclose = () => {
    if (sendIntervalId) clearInterval(sendIntervalId);
    sendIntervalId = null;
    callbacks.onClose?.(client);
  };

  return client;
}
