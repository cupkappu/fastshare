export interface TextMessage {
  type: 'text-update';
  content: string;
  timestamp: number;
}

interface TextChunkMessage {
  type: 'text-share-chunk';
  id: string;
  index: number;
  total: number;
  data: string;
  timestamp: number;
}

interface IncomingChunkedText {
  total: number;
  timestamp: number;
  chunks: Array<Uint8Array | undefined>;
  received: number;
}

const MAX_SINGLE_MESSAGE_BYTES = 48 * 1024;
const CHUNK_BYTES = 16 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isTextMessage(value: unknown): value is TextMessage {
  return (
    isRecord(value) &&
    value.type === 'text-update' &&
    typeof value.content === 'string' &&
    typeof value.timestamp === 'number'
  );
}

function isTextChunkMessage(value: unknown): value is TextChunkMessage {
  return (
    isRecord(value) &&
    value.type === 'text-share-chunk' &&
    typeof value.id === 'string' &&
    typeof value.index === 'number' &&
    typeof value.total === 'number' &&
    typeof value.data === 'string' &&
    typeof value.timestamp === 'number'
  );
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export class P2PTextShare {
  private textChannel: RTCDataChannel | null = null;
  private lastReceivedContent = '';
  private isLocalUpdate = false;
  private incomingChunkedText = new Map<string, IncomingChunkedText>();

  setChannel(textChannel: RTCDataChannel) {
    this.textChannel = textChannel;
    this.textChannel.onmessage = (event) => this.handleTextMessage(event);
    console.log('[P2PTextShare] Text channel configured');
  }

  sendText(content: string): void {
    if (!this.textChannel || this.textChannel.readyState !== 'open') {
      console.warn('[P2PTextShare] Text channel not ready');
      return;
    }

    this.isLocalUpdate = true;
    this.lastReceivedContent = content;

    const message: TextMessage = {
      type: 'text-update',
      content,
      timestamp: Date.now(),
    };
    const json = JSON.stringify(message);
    const bytes = new TextEncoder().encode(json);

    if (bytes.byteLength <= MAX_SINGLE_MESSAGE_BYTES) {
      this.textChannel.send(json);
      return;
    }

    // DataChannel messages have a 64 KiB-class limit; split large inline images
    // into ordered UTF-8/base64 frames and reassemble them on the peer.
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const total = Math.ceil(bytes.byteLength / CHUNK_BYTES);
    for (let index = 0; index < total; index += 1) {
      const start = index * CHUNK_BYTES;
      const chunk = bytes.subarray(start, Math.min(start + CHUNK_BYTES, bytes.byteLength));
      const chunkMessage: TextChunkMessage = {
        type: 'text-share-chunk',
        id,
        index,
        total,
        data: bytesToBase64(chunk),
        timestamp: message.timestamp,
      };
      this.textChannel.send(JSON.stringify(chunkMessage));
    }
  }

  private handleTextMessage(event: MessageEvent) {
    if (typeof event.data !== 'string') {
      return;
    }

    try {
      const message: unknown = JSON.parse(event.data);
      if (isTextMessage(message)) {
        this.handleTextUpdate(message.content, message.timestamp);
        return;
      }
      if (isTextChunkMessage(message)) {
        this.handleTextChunk(message);
      }
    } catch (error) {
      console.error('[P2PTextShare] Failed to parse text message:', error);
    }
  }

  private handleTextChunk(message: TextChunkMessage) {
    if (
      !Number.isInteger(message.total) ||
      message.total < 1 ||
      message.total > 1000 ||
      !Number.isInteger(message.index) ||
      message.index < 0 ||
      message.index >= message.total
    ) {
      console.warn('[P2PTextShare] Invalid text chunk metadata');
      return;
    }

    let pending = this.incomingChunkedText.get(message.id);
    if (!pending) {
      pending = {
        total: message.total,
        timestamp: message.timestamp,
        chunks: new Array<Uint8Array | undefined>(message.total),
        received: 0,
      };
      this.incomingChunkedText.set(message.id, pending);
    }

    if (pending.total !== message.total) {
      this.incomingChunkedText.delete(message.id);
      return;
    }

    if (pending.chunks[message.index]) {
      return;
    }

    try {
      pending.chunks[message.index] = base64ToBytes(message.data);
    } catch (error) {
      this.incomingChunkedText.delete(message.id);
      console.error('[P2PTextShare] Failed to decode text chunk:', error);
      return;
    }
    pending.received += 1;

    if (pending.received < pending.total) {
      return;
    }

    this.incomingChunkedText.delete(message.id);
    const totalBytes = pending.chunks.reduce(
      (sum, chunk) => sum + (chunk?.byteLength || 0),
      0
    );
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of pending.chunks) {
      if (!chunk) {
        return;
      }
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }

    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(combined));
      if (!isTextMessage(parsed)) {
        console.warn('[P2PTextShare] Reassembled payload is not a text update');
        return;
      }
      this.handleTextUpdate(parsed.content, parsed.timestamp || pending.timestamp);
    } catch (error) {
      console.error('[P2PTextShare] Failed to reassemble text message:', error);
    }
  }

  private handleTextUpdate(content: string, timestamp: number) {
    // Check if this is an echo of our own update.
    if (this.isLocalUpdate && content === this.lastReceivedContent) {
      this.isLocalUpdate = false;
      return;
    }

    this.lastReceivedContent = content;
    this.dispatchEvent('text-update', {
      content,
      timestamp,
    });
  }

  private dispatchEvent(type: 'text-update', detail: { content: string; timestamp: number }) {
    window.dispatchEvent(new CustomEvent(type, { detail }));
  }

  close() {
    this.textChannel = null;
    this.lastReceivedContent = '';
    this.isLocalUpdate = false;
    this.incomingChunkedText.clear();
  }
}

export const p2pTextShare = new P2PTextShare();
