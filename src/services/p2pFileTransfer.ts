import { sha256Hex } from '../utils/sha256';

const CHUNK_SIZE = 16 * 1024;
const MAX_BUFFERED_BYTES = 512 * 1024;
const BUFFERED_LOW_THRESHOLD = 128 * 1024;
const ACK_TIMEOUT_MS = 10000;
const TRANSFER_TIMEOUT_MS = 30000;
const INCOMPLETE_TIMEOUT_MS = 5000;

interface ControlMessage {
  type: string;
  version: number;
  payload: Record<string, unknown>;
}

interface FileMeta {
  sessionId: string;
  fileId: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  totalChunks: number;
  chunkSize: number;
  sha256?: string;
}

interface FileEndPayload {
  sessionId: string;
  fileId: string;
  sha256: string;
}

interface AckPayload {
  originalType: string;
  id: string;
}

interface TransferCompletePayload {
  sessionId: string;
  fileId: string;
  sha256Match: boolean;
}

interface TransferFailedPayload {
  sessionId: string;
  fileId: string;
  reason: string;
}

interface ActiveTransfer {
  fileMeta: FileMeta;
  chunks: ArrayBuffer[];
  receivedChunks: number;
  receivedBytes: number;
  isSender: boolean;
  fileEnd?: FileEndPayload;
  completionTimer?: number;
  finalized?: boolean;
  resolve: () => void;
  reject: (error: Error) => void;
}

interface PendingAck {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: number;
}

type TransferEventType =
  | 'file-incoming'
  | 'file-progress'
  | 'file-complete'
  | 'file-failed'
  | 'transfer-complete'
  | 'transfer-failed';

interface TransferEvent {
  transferId: string;
  fileName?: string;
  fileSize?: number;
  mimeType?: string;
  progress?: number;
  blob?: Blob;
  sha256?: string;
  error?: string;
  sha256Match?: boolean;
}

export class P2PFileTransfer {
  private controlChannel: RTCDataChannel | null = null;
  private fileChannel: RTCDataChannel | null = null;
  private activeTransfers: Map<string, ActiveTransfer> = new Map();
  private pendingAcks: Map<string, PendingAck> = new Map();
  private notifiedTransfers: Set<string> = new Set();
  private sendQueue: Promise<void> = Promise.resolve();
  private incomingChunkQueue: Promise<void> = Promise.resolve();

  setChannels(controlChannel: RTCDataChannel, fileChannel: RTCDataChannel) {
    this.controlChannel = controlChannel;
    this.fileChannel = fileChannel;
    this.fileChannel.binaryType = 'arraybuffer';
    this.fileChannel.bufferedAmountLowThreshold = BUFFERED_LOW_THRESHOLD;

    this.controlChannel.onmessage = (event) => this.handleControlMessage(event);
    this.fileChannel.onmessage = (event) => this.handleFileData(event);

    console.log('[P2PFileTransfer] Channels configured');
  }

  sendFile(file: File, sessionId: string): Promise<void> {
    const run = this.sendQueue.then(() => this.sendFileInternal(file, sessionId));
    this.sendQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async sendFileInternal(file: File, sessionId: string): Promise<void> {
    this.assertChannelsOpen();

    const fileId = this.generateUUID();
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    const buffer = await file.arrayBuffer();
    const sha256 = await sha256Hex(new Uint8Array(buffer));
    const fileMeta: FileMeta = {
      sessionId,
      fileId,
      fileName: file.name,
      fileSize: file.size,
      mimeType: file.type || 'application/octet-stream',
      totalChunks,
      chunkSize: CHUNK_SIZE,
      sha256,
    };

    const completionPromise = new Promise<void>((resolve, reject) => {
      const transfer: ActiveTransfer = {
        fileMeta,
        chunks: [],
        receivedChunks: 0,
        receivedBytes: 0,
        isSender: true,
        resolve,
        reject,
      };
      this.activeTransfers.set(fileId, transfer);
    });
    void completionPromise.catch(() => undefined);
    const transfer = this.activeTransfers.get(fileId);
    if (!transfer) {
      throw new Error('Failed to initialize transfer');
    }

    try {
      const ackPromise = this.waitForAck(fileId, 'file-meta');
      void ackPromise.catch(() => undefined);
      const metaSent = this.sendControlMessage({
        type: 'file-meta',
        version: 1,
        payload: { ...fileMeta },
      });
      if (!metaSent) {
        throw new Error('Control channel not ready');
      }
      await ackPromise;

      transfer.completionTimer = window.setTimeout(() => {
        const current = this.activeTransfers.get(fileId);
        if (current === transfer) {
          this.removeTransfer(fileId);
          const timeoutError = new Error('Transfer timed out waiting for receiver verification');
          current.reject(timeoutError);
          this.dispatchEvent('transfer-failed', {
            transferId: fileId,
            fileName: file.name,
            error: timeoutError.message,
          });
        }
      }, TRANSFER_TIMEOUT_MS);

      let offset = 0;
      let seq = 0;
      while (offset < buffer.byteLength) {
        const chunk = buffer.slice(offset, offset + CHUNK_SIZE);
        await this.sendChunkWithBackpressure(chunk);
        offset += CHUNK_SIZE;
        seq += 1;

        this.dispatchEvent('file-progress', {
          transferId: fileId,
          fileName: file.name,
          progress: totalChunks > 0 ? seq / totalChunks : 1,
        });
      }

      const endSent = this.sendControlMessage({
        type: 'file-end',
        version: 1,
        payload: { sessionId, fileId, sha256 },
      });
      if (!endSent) {
        throw new Error('Control channel not ready');
      }

      await completionPromise;
    } catch (error) {
      this.clearAck(`file-meta:${fileId}`, error instanceof Error ? error : new Error(String(error)));
      if (this.activeTransfers.get(fileId) === transfer) {
        this.removeTransfer(fileId);
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  private handleControlMessage(event: MessageEvent) {
    try {
      const message: ControlMessage = JSON.parse(event.data);
      console.log('[P2PFileTransfer] Control message:', message.type);

      switch (message.type) {
        case 'file-meta':
          this.handleFileMeta(message.payload as unknown as FileMeta);
          break;
        case 'file-end':
          this.handleFileEnd(message.payload as unknown as FileEndPayload);
          break;
        case 'ack':
          this.handleAck(message.payload as unknown as AckPayload);
          break;
        case 'chunk-ack':
          break;
        case 'transfer-complete':
          this.handleTransferComplete(message.payload as unknown as TransferCompletePayload);
          break;
        case 'transfer-failed':
          this.handleTransferFailed(message.payload as unknown as TransferFailedPayload);
          break;
        case 'reject':
          this.handleReject(message.payload as unknown as { fileId: string; reason: string });
          break;
        case 'cancel':
          this.handleCancel(message.payload as unknown as { sessionId: string; reason: string });
          break;
        case 'pause':
        case 'resume':
          break;
      }
    } catch (error) {
      console.error('[P2PFileTransfer] Failed to parse control message:', error);
    }
  }

  private handleFileData(event: MessageEvent) {
    if (event.data instanceof ArrayBuffer) {
      this.collectIncomingChunk(event.data);
      return;
    }
    if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
      const blob = event.data;
      this.incomingChunkQueue = this.incomingChunkQueue.then(async () => {
        const buffer = await blob.arrayBuffer();
        this.collectIncomingChunk(buffer);
      });
      void this.incomingChunkQueue.catch((error) => {
        console.error('[P2PFileTransfer] Failed to read blob chunk:', error);
      });
    }
  }

  private collectIncomingChunk(buffer: ArrayBuffer) {
    const receiving = this.findReceivingTransfer();
    if (!receiving) {
      console.warn('[P2PFileTransfer] Dropping chunk without active incoming transfer');
      return;
    }
    const { fileId, transfer } = receiving;
    transfer.chunks.push(buffer);
    transfer.receivedChunks += 1;
    transfer.receivedBytes += buffer.byteLength;

    const totalChunks = transfer.fileMeta.totalChunks;
    this.dispatchEvent('file-progress', {
      transferId: fileId,
      fileName: transfer.fileMeta.fileName,
      progress: totalChunks > 0 ? transfer.receivedChunks / totalChunks : 1,
    });

    if (transfer.fileEnd && transfer.receivedChunks >= totalChunks) {
      this.scheduleIncomingFinalize(fileId);
    }
  }

  private findReceivingTransfer(): { fileId: string; transfer: ActiveTransfer } | null {
    for (const [fileId, transfer] of this.activeTransfers.entries()) {
      if (
        !transfer.isSender &&
        !transfer.finalized &&
        transfer.receivedChunks < transfer.fileMeta.totalChunks
      ) {
        return { fileId, transfer };
      }
    }
    return null;
  }

  private handleFileMeta(payload: FileMeta) {
    if (this.notifiedTransfers.has(payload.fileId)) {
      console.log('[P2PFileTransfer] Ignoring duplicate file-meta for:', payload.fileId);
      return;
    }
    this.notifiedTransfers.add(payload.fileId);

    const transfer: ActiveTransfer = {
      fileMeta: payload,
      chunks: [],
      receivedChunks: 0,
      receivedBytes: 0,
      isSender: false,
      resolve: () => undefined,
      reject: () => undefined,
    };
    this.activeTransfers.set(payload.fileId, transfer);

    this.dispatchEvent('file-incoming', {
      transferId: payload.fileId,
      fileName: payload.fileName,
      fileSize: payload.fileSize,
      mimeType: payload.mimeType,
    });

    this.sendControlMessage({
      type: 'ack',
      version: 1,
      payload: {
        originalType: 'file-meta',
        id: payload.fileId,
      },
    });
  }

  private handleFileEnd(payload: FileEndPayload) {
    const transfer = this.activeTransfers.get(payload.fileId);
    if (!transfer || transfer.isSender) {
      return;
    }

    transfer.fileEnd = payload;
    if (transfer.receivedChunks >= transfer.fileMeta.totalChunks) {
      this.scheduleIncomingFinalize(payload.fileId);
      return;
    }

    if (!transfer.completionTimer) {
      transfer.completionTimer = window.setTimeout(() => {
        const current = this.activeTransfers.get(payload.fileId);
        if (current === transfer && !transfer.finalized) {
          this.failIncomingTransfer(payload.fileId, 'INCOMPLETE_TRANSFER');
        }
      }, INCOMPLETE_TIMEOUT_MS);
    }
  }

  private scheduleIncomingFinalize(fileId: string) {
    const transfer = this.activeTransfers.get(fileId);
    if (!transfer || transfer.finalized || !transfer.fileEnd) {
      return;
    }
    if (transfer.completionTimer) {
      window.clearTimeout(transfer.completionTimer);
      transfer.completionTimer = undefined;
    }
    transfer.finalized = true;
    void this.finalizeIncomingTransfer(fileId, transfer);
  }

  private async finalizeIncomingTransfer(fileId: string, transfer: ActiveTransfer) {
    const meta = transfer.fileMeta;
    if (
      transfer.receivedChunks !== meta.totalChunks ||
      transfer.receivedBytes !== meta.fileSize
    ) {
      this.failIncomingTransfer(fileId, 'INCOMPLETE_TRANSFER');
      return;
    }

    const combined = new Uint8Array(meta.fileSize);
    let offset = 0;
    for (const chunk of transfer.chunks) {
      combined.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }

    let actualSha256: string;
    try {
      actualSha256 = await sha256Hex(combined);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'CHECKSUM_FAILED';
      this.failIncomingTransfer(fileId, `CHECKSUM_FAILED: ${reason}`);
      return;
    }

    const expectedSha256 = transfer.fileEnd?.sha256 || meta.sha256;
    if (!expectedSha256) {
      this.failIncomingTransfer(fileId, 'CHECKSUM_MISSING');
      return;
    }
    if (actualSha256 !== expectedSha256) {
      this.failIncomingTransfer(fileId, 'CHECKSUM_MISMATCH');
      return;
    }
    if (this.activeTransfers.get(fileId) !== transfer) {
      return;
    }

    this.activeTransfers.delete(fileId);
    const blob = new Blob([combined], { type: meta.mimeType });

    this.dispatchEvent('file-complete', {
      transferId: fileId,
      fileName: meta.fileName,
      fileSize: meta.fileSize,
      mimeType: meta.mimeType,
      blob,
      sha256: actualSha256,
      sha256Match: true,
    });

    this.sendControlMessage({
      type: 'transfer-complete',
      version: 1,
      payload: {
        sessionId: meta.sessionId,
        fileId,
        sha256Match: true,
      },
    });
  }

  private failIncomingTransfer(fileId: string, reason: string) {
    const transfer = this.activeTransfers.get(fileId);
    if (!transfer) {
      return;
    }
    const fileName = transfer.fileMeta.fileName;
    this.removeTransfer(fileId);
    this.dispatchEvent('file-failed', {
      transferId: fileId,
      fileName,
      error: reason,
    });
    this.sendControlMessage({
      type: 'transfer-failed',
      version: 1,
      payload: {
        sessionId: transfer.fileMeta.sessionId,
        fileId,
        reason,
      },
    });
  }

  private handleAck(payload: AckPayload) {
    this.resolveAck(`${payload.originalType}:${payload.id}`);
  }

  private handleTransferComplete(payload: TransferCompletePayload) {
    const transfer = this.activeTransfers.get(payload.fileId);
    if (!transfer) {
      return;
    }
    this.removeTransfer(payload.fileId);
    this.dispatchEvent('transfer-complete', {
      transferId: payload.fileId,
      fileName: transfer.fileMeta.fileName,
      sha256Match: payload.sha256Match,
    });
    if (payload.sha256Match) {
      transfer.resolve();
    } else {
      transfer.reject(new Error('CHECKSUM_MISMATCH'));
    }
  }

  private handleTransferFailed(payload: TransferFailedPayload) {
    const transfer = this.activeTransfers.get(payload.fileId);
    if (!transfer) {
      return;
    }
    this.removeTransfer(payload.fileId);
    this.dispatchEvent('transfer-failed', {
      transferId: payload.fileId,
      fileName: transfer.fileMeta.fileName,
      error: payload.reason,
    });
    transfer.reject(new Error(payload.reason));
  }

  private handleReject(payload: { fileId: string; reason: string }) {
    const transfer = this.activeTransfers.get(payload.fileId);
    if (transfer) {
      this.removeTransfer(payload.fileId);
      transfer.reject(new Error(payload.reason));
    }
    this.dispatchEvent('file-failed', {
      transferId: payload.fileId,
      error: payload.reason,
    });
  }

  private handleCancel(payload: { sessionId: string; reason: string }) {
    for (const [fileId, transfer] of this.activeTransfers.entries()) {
      if (transfer.fileMeta.sessionId === payload.sessionId) {
        this.removeTransfer(fileId);
        transfer.reject(new Error(payload.reason));
        this.dispatchEvent('transfer-failed', {
          transferId: fileId,
          fileName: transfer.fileMeta.fileName,
          error: payload.reason,
        });
        break;
      }
    }
  }

  private waitForAck(fileId: string, originalType: string): Promise<void> {
    const key = `${originalType}:${fileId}`;
    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pendingAcks.delete(key);
        reject(new Error(`Timed out waiting for ${originalType} acknowledgment`));
      }, ACK_TIMEOUT_MS);
      this.pendingAcks.set(key, { resolve, reject, timer });
    });
  }

  private resolveAck(key: string) {
    const pending = this.pendingAcks.get(key);
    if (!pending) {
      return;
    }
    window.clearTimeout(pending.timer);
    this.pendingAcks.delete(key);
    pending.resolve();
  }

  private clearAck(key: string, error: Error) {
    const pending = this.pendingAcks.get(key);
    if (!pending) {
      return;
    }
    window.clearTimeout(pending.timer);
    this.pendingAcks.delete(key);
    pending.reject(error);
  }

  private removeTransfer(fileId: string): ActiveTransfer | null {
    const transfer = this.activeTransfers.get(fileId);
    if (!transfer) {
      return null;
    }
    if (transfer.completionTimer) {
      window.clearTimeout(transfer.completionTimer);
      transfer.completionTimer = undefined;
    }
    this.activeTransfers.delete(fileId);
    return transfer;
  }

  private assertChannelsOpen() {
    if (
      !this.controlChannel ||
      this.controlChannel.readyState !== 'open' ||
      !this.fileChannel ||
      this.fileChannel.readyState !== 'open'
    ) {
      throw new Error('Data channels not ready');
    }
  }

  private sendControlMessage(message: ControlMessage): boolean {
    if (!this.controlChannel || this.controlChannel.readyState !== 'open') {
      return false;
    }
    this.controlChannel.send(JSON.stringify(message));
    return true;
  }

  private async sendChunkWithBackpressure(chunk: ArrayBuffer): Promise<void> {
    const channel = this.fileChannel;
    if (!channel || channel.readyState !== 'open') {
      throw new Error('File channel not ready');
    }

    if (channel.bufferedAmount > MAX_BUFFERED_BYTES) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          channel.removeEventListener('bufferedamountlow', onLow);
          channel.removeEventListener('close', onClose);
        };
        const onLow = () => {
          cleanup();
          resolve();
        };
        const onClose = () => {
          cleanup();
          reject(new Error('File channel closed'));
        };
        channel.addEventListener('bufferedamountlow', onLow);
        channel.addEventListener('close', onClose, { once: true });
        if (channel.readyState !== 'open') {
          onClose();
          return;
        }
        if (channel.bufferedAmount <= channel.bufferedAmountLowThreshold) {
          onLow();
        }
      });
    }

    if (channel.readyState !== 'open') {
      throw new Error('File channel closed');
    }
    channel.send(chunk);
  }

  private dispatchEvent(type: TransferEventType, detail: TransferEvent) {
    window.dispatchEvent(new CustomEvent(type, { detail }));
  }

  private generateUUID(): string {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  close() {
    for (const [fileId, transfer] of this.activeTransfers.entries()) {
      if (transfer.completionTimer) {
        window.clearTimeout(transfer.completionTimer);
      }
      if (transfer.isSender) {
        transfer.reject(new Error('Connection closed'));
      } else {
        this.dispatchEvent('file-failed', {
          transferId: fileId,
          fileName: transfer.fileMeta.fileName,
          error: 'Connection closed',
        });
      }
    }
    for (const pending of this.pendingAcks.values()) {
      window.clearTimeout(pending.timer);
      pending.reject(new Error('Connection closed'));
    }
    this.activeTransfers.clear();
    this.pendingAcks.clear();
    this.notifiedTransfers.clear();
    this.controlChannel = null;
    this.fileChannel = null;
    this.sendQueue = Promise.resolve();
    this.incomingChunkQueue = Promise.resolve();
  }
}

export const p2pFileTransfer = new P2PFileTransfer();
