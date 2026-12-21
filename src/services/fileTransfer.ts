import { wsClient } from './wsClient';
import { sha256Hex } from '../utils/sha256';

const CHUNK_SIZE = 64 * 1024; // 64KB chunks

interface ActiveRelayTransfer {
  fileName: string;
  fileSize: number;
  fileType: string;
  totalChunks: number;
  receivedChunks: number;
  receivedBytes: number;
  chunks: ArrayBuffer[];
  from: string;
  fromName: string;
  sha256?: string;
}

interface IncomingMetaMessage {
  type: 'file-meta';
  sessionId?: string;
  from?: string;
  fromName?: string;
  transferId?: string;
  fileName?: string;
  fileSize?: number;
  fileType?: string;
  sha256?: string;
}

interface IncomingChunkMessage {
  type: 'file-chunk';
  sessionId?: string;
  from?: string;
  transferId?: string;
  chunk?: string;
  chunkIndex?: number;
  totalChunks?: number;
}

interface IncomingEndMessage {
  type: 'file-end';
  sessionId?: string;
  from?: string;
  transferId?: string;
  sha256?: string;
}

interface IncomingCancelMessage {
  type: 'file-cancel';
  sessionId?: string;
  from?: string;
  transferId?: string;
  reason?: string;
}

class FileTransferService {
  private activeTransfers: Map<string, ActiveRelayTransfer> = new Map();
  private sessionId: string | null = null;
  private peerId: string | null = null;

  constructor() {
    wsClient.onMessage((msg) => {
      const payload =
        typeof msg.payload === 'object' && msg.payload !== null
          ? (msg.payload as Record<string, unknown>)
          : {};
      if (msg.type === 'file-meta') {
        this.handleIncomingFileMeta({
          type: 'file-meta',
          ...(payload as Partial<IncomingMetaMessage>),
        });
      } else if (msg.type === 'file-chunk') {
        this.handleIncomingChunk({
          type: 'file-chunk',
          ...(payload as Partial<IncomingChunkMessage>),
        });
      } else if (msg.type === 'file-end') {
        void this.handleIncomingEnd({
          type: 'file-end',
          ...(payload as Partial<IncomingEndMessage>),
        });
      } else if (msg.type === 'file-cancel') {
        this.handleIncomingCancel({
          type: 'file-cancel',
          ...(payload as Partial<IncomingCancelMessage>),
        });
      }
    });
  }

  setSession(sessionId: string, peerId: string) {
    if (this.sessionId && this.sessionId !== sessionId) {
      this.clearSession();
    }
    this.sessionId = sessionId;
    this.peerId = peerId;
  }

  clearSession() {
    for (const transferId of this.activeTransfers.keys()) {
      window.dispatchEvent(
        new CustomEvent('file-failed', {
          detail: { transferId, error: 'Session closed' },
        })
      );
    }
    this.activeTransfers.clear();
    this.sessionId = null;
    this.peerId = null;
  }

  async sendFile(targetClientId: string, file: File): Promise<void> {
    const sessionId = this.sessionId;
    const peerId = this.peerId;
    if (!sessionId || !peerId) {
      throw new Error('Pairing required');
    }
    if (targetClientId !== peerId) {
      throw new Error('Target is not your paired peer');
    }
    if (!Number.isFinite(file.size) || file.size < 0) {
      throw new Error('Invalid file');
    }

    const transferId = `transfer-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    const assertSession = () => {
      if (this.sessionId !== sessionId || this.peerId !== peerId) {
        throw new Error('Session closed');
      }
    };

    const buffer = await file.arrayBuffer();
    const sha256 = await sha256Hex(new Uint8Array(buffer));
    assertSession();
    wsClient.send({
      type: 'file-meta',
      payload: {
        sessionId,
        to: targetClientId,
        transferId,
        fileName: file.name,
        fileSize: file.size,
        fileType: file.type || 'application/octet-stream',
        sha256,
      },
    });

    let offset = 0;
    let chunkIndex = 0;

    while (offset < buffer.byteLength) {
      assertSession();
      const chunk = buffer.slice(offset, offset + CHUNK_SIZE);
      await this.sendChunk(
        sessionId,
        targetClientId,
        transferId,
        chunk,
        chunkIndex,
        totalChunks
      );
      offset += CHUNK_SIZE;
      chunkIndex++;
    }

    assertSession();
    wsClient.send({
      type: 'file-end',
      payload: { sessionId, to: targetClientId, transferId, sha256 },
    });
  }

  private async sendChunk(
    sessionId: string,
    targetClientId: string,
    transferId: string,
    chunk: ArrayBuffer,
    chunkIndex: number,
    totalChunks: number
  ): Promise<void> {
    const uint8Array = new Uint8Array(chunk);
    let binary = '';
    for (let i = 0; i < uint8Array.byteLength; i++) {
      binary += String.fromCharCode(uint8Array[i]);
    }
    const base64 = btoa(binary);

    wsClient.send({
      type: 'file-chunk',
      payload: {
        sessionId,
        to: targetClientId,
        transferId,
        chunk: base64,
        chunkIndex,
        totalChunks,
      },
    });

    // Small delay to prevent flooding
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }

  private matchesSession(message: { sessionId?: string; from?: string }): boolean {
    return (
      !!this.sessionId &&
      !!this.peerId &&
      message.sessionId === this.sessionId &&
      message.from === this.peerId
    );
  }

  private handleIncomingFileMeta(msg: IncomingMetaMessage) {
    if (!this.matchesSession(msg)) {
      return;
    }
    if (
      typeof msg.transferId !== 'string' ||
      typeof msg.fileName !== 'string' ||
      typeof msg.fileSize !== 'number' ||
      !Number.isSafeInteger(msg.fileSize) ||
      msg.fileSize < 0
    ) {
      return;
    }
    if (
      msg.sha256 !== undefined &&
      (typeof msg.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(msg.sha256))
    ) {
      return;
    }
    if (this.activeTransfers.has(msg.transferId)) {
      return;
    }
    const totalChunks = Math.ceil(msg.fileSize / CHUNK_SIZE);
    this.activeTransfers.set(msg.transferId, {
      fileName: msg.fileName,
      fileSize: msg.fileSize,
      fileType: msg.fileType || 'application/octet-stream',
      totalChunks,
      receivedChunks: 0,
      receivedBytes: 0,
      chunks: [],
      from: msg.from || '',
      fromName: msg.fromName || 'Unknown Device',
      sha256: typeof msg.sha256 === 'string' ? msg.sha256.toLowerCase() : undefined,
    });

    window.dispatchEvent(
      new CustomEvent('file-incoming', {
        detail: {
          transferId: msg.transferId,
          from: msg.from,
          fromName: msg.fromName,
          fileName: msg.fileName,
          fileSize: msg.fileSize,
          fileType: msg.fileType,
          mimeType: msg.fileType,
        },
      })
    );
  }

  private handleIncomingChunk(msg: IncomingChunkMessage) {
    if (!this.matchesSession(msg)) {
      return;
    }
    if (typeof msg.transferId !== 'string') {
      return;
    }
    const transfer = this.activeTransfers.get(msg.transferId);
    if (!transfer) {
      return;
    }
    if (
      typeof msg.chunk !== 'string' ||
      msg.chunk.length === 0 ||
      !Number.isInteger(msg.chunkIndex) ||
      msg.chunkIndex !== transfer.receivedChunks ||
      !Number.isInteger(msg.totalChunks) ||
      msg.totalChunks !== transfer.totalChunks
    ) {
      return;
    }

    let bytes: Uint8Array;
    try {
      const binary = atob(msg.chunk);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
    } catch {
      return;
    }

    transfer.chunks.push(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    transfer.receivedChunks++;
    transfer.receivedBytes += bytes.byteLength;

    window.dispatchEvent(
      new CustomEvent('file-progress', {
        detail: {
          transferId: msg.transferId,
          progress:
            transfer.totalChunks > 0
              ? transfer.receivedChunks / transfer.totalChunks
              : 1,
        },
      })
    );
  }

  private async handleIncomingEnd(msg: IncomingEndMessage) {
    if (!this.matchesSession(msg)) {
      return;
    }
    if (typeof msg.transferId !== 'string') {
      return;
    }
    const transfer = this.activeTransfers.get(msg.transferId);
    if (!transfer) {
      return;
    }
    this.activeTransfers.delete(msg.transferId);
    if (
      transfer.receivedChunks !== transfer.totalChunks ||
      transfer.receivedBytes !== transfer.fileSize
    ) {
      window.dispatchEvent(
        new CustomEvent('file-failed', {
          detail: { transferId: msg.transferId, error: 'INCOMPLETE_TRANSFER' },
        })
      );
      return;
    }
    if (
      msg.sha256 !== undefined &&
      (typeof msg.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(msg.sha256))
    ) {
      window.dispatchEvent(
        new CustomEvent('file-failed', {
          detail: { transferId: msg.transferId, error: 'CHECKSUM_INVALID' },
        })
      );
      return;
    }

    const combined = new Uint8Array(transfer.fileSize);
    let offset = 0;
    for (const chunk of transfer.chunks) {
      combined.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }

    const expectedSha256 =
      typeof msg.sha256 === 'string'
        ? msg.sha256.toLowerCase()
        : transfer.sha256;
    let actualSha256: string | null = null;
    if (expectedSha256) {
      try {
        actualSha256 = await sha256Hex(combined);
      } catch {
        window.dispatchEvent(
          new CustomEvent('file-failed', {
            detail: { transferId: msg.transferId, error: 'CHECKSUM_FAILED' },
          })
        );
        return;
      }
      if (actualSha256 !== expectedSha256) {
        window.dispatchEvent(
          new CustomEvent('file-failed', {
            detail: { transferId: msg.transferId, error: 'CHECKSUM_MISMATCH' },
          })
        );
        return;
      }
    }

    const blob = new Blob([combined], { type: transfer.fileType });
    const detail: Record<string, unknown> = {
      transferId: msg.transferId,
      blob,
      fileName: transfer.fileName,
    };
    if (actualSha256) {
      detail.sha256 = actualSha256;
      detail.sha256Match = true;
    }
    window.dispatchEvent(new CustomEvent('file-complete', { detail }));
  }

  private handleIncomingCancel(msg: IncomingCancelMessage) {
    if (!this.matchesSession(msg)) {
      return;
    }
    if (typeof msg.transferId !== 'string') {
      return;
    }
    if (!this.activeTransfers.has(msg.transferId)) {
      return;
    }
    this.activeTransfers.delete(msg.transferId);
    window.dispatchEvent(
      new CustomEvent('file-failed', {
        detail: { transferId: msg.transferId, error: msg.reason || 'Transfer cancelled' },
      })
    );
  }
}

export const fileTransferService = new FileTransferService();
