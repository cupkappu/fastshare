export interface Client {
  clientId: string;
  name: string;
  browser?: string;
  os?: string;
  connectedAt: number;
  status?: 'online' | 'offline' | 'busy';
}

export interface FileTransfer {
  transferId: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  progress: number;
  status: 'pending' | 'transferring' | 'complete' | 'error';
  direction: 'incoming' | 'outgoing';
  from?: string;
  to?: string;
  error?: string;
}

export interface Message {
  type: string;
  [key: string]: unknown;
}

export interface IncomingFile {
  transferId: string;
  from: string;
  fromName: string;
  fileName: string;
  fileSize: number;
  fileType: string;
  chunks: ArrayBuffer[];
  totalChunks?: number;
  receivedChunks: number;
}

export interface P2PDevice {
  deviceId: string;
  displayName: string;
  status: 'online' | 'offline' | 'busy';
  lastSeenAt: number;
}

export type TransferMode = 'relay' | 'p2p';

export interface PairingConfig {
  codeTtlMs: number;
  maxAttempts: number;
  verifyWindowMs?: number;
}


export interface IdentityInfo {
  mode: 'off' | 'header' | string;
  authenticated: boolean;
  account: string | null;
}
export interface ServerHelloPayload {
  protocol: number;
  publicMode: boolean;
  discoveryEnabled: boolean;
  pairing: PairingConfig;
  disconnectGraceMs?: number;
  identity?: IdentityInfo;
  accountDiscoveryEnabled?: boolean;
}

export interface PairedPeer {
  deviceId: string;
  displayName: string;
}

export interface PairEstablishedPayload {
  sessionId: string;
  role: string;
  reason: string;
  peer: PairedPeer;
  resumeToken?: string;
  deviceId?: string;
  peerConnected?: boolean;
  disconnectGraceMs?: number;
}
