import { useState, useCallback, useEffect, useRef } from 'react';
import { wsClient } from '../services/wsClient';
import { fileTransferService } from '../services/fileTransfer';
import { Client, IdentityInfo, PairedPeer, PairEstablishedPayload, PairingConfig, ServerHelloPayload } from '../types';
import { formatPairingError } from '../utils/pairingErrors';

const RESUME_TOKEN_STORAGE_KEY = 'fastshare-relay-resume-token';
const DEFAULT_DISCONNECT_GRACE_MS = 300000;

interface ServerConfigState {
  publicMode: boolean;
  discoveryEnabled: boolean;
  pairing: PairingConfig;
  disconnectGraceMs: number;
  identity: IdentityInfo;
  accountDiscoveryEnabled: boolean;
}

const DEFAULT_PAIRING: PairingConfig = {
  codeTtlMs: 120000,
  maxAttempts: 5,
};

const DEFAULT_IDENTITY: IdentityInfo = {
  mode: 'off',
  authenticated: false,
  account: null,
};

const DEFAULT_SERVER_CONFIG: ServerConfigState = {
  publicMode: true,
  discoveryEnabled: false,
  pairing: DEFAULT_PAIRING,
  disconnectGraceMs: DEFAULT_DISCONNECT_GRACE_MS,
  identity: DEFAULT_IDENTITY,
  accountDiscoveryEnabled: false,
};

export interface UseWebSocketReturn {
  connected: boolean;
  registered: boolean;
  clientId: string | null;
  clientName: string | null;
  ownName: string | null;
  pairedPeer: PairedPeer | null;
  peerOnline: boolean;
  clients: Client[];
  error: string | null;
  shortCode: string | null;
  shortCodeExpiry: number | null;
  publicMode: boolean;
  discoveryEnabled: boolean;
  pairingConfig: PairingConfig;
  disconnectGraceMs: number;
  identity: IdentityInfo;
  accountDiscoveryEnabled: boolean;
  devicesLoading: boolean;
  refreshClients: () => void;
  pairWithDiscovered: (clientId: string) => Promise<void>;
  connectWithCode: (shortCode: string) => Promise<void>;
  generateShortCode: () => Promise<string>;
  revokeShortCode: () => void;
  unpair: () => void;
  sendText: (text: string) => void;
}

function readStoredResumeToken(): string | null {
  try {
    return window.sessionStorage.getItem(RESUME_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function useWebSocket(): UseWebSocketReturn {
  const [connected, setConnected] = useState(false);
  const [registered, setRegistered] = useState(false);
  const [ownName, setOwnName] = useState<string | null>(null);
  const [pairedPeer, setPairedPeer] = useState<PairedPeer | null>(null);
  const [peerOnline, setPeerOnline] = useState(false);
  const [clients, setClients] = useState<Client[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [shortCode, setShortCode] = useState<string | null>(null);
  const [shortCodeExpiry, setShortCodeExpiry] = useState<number | null>(null);
  const [serverConfig, setServerConfig] = useState<ServerConfigState>(DEFAULT_SERVER_CONFIG);
  const [devicesLoading, setDevicesLoading] = useState(false);

  const sessionRef = useRef<{ sessionId: string; peer: PairedPeer } | null>(null);
  const codeRef = useRef<string | null>(null);
  const deviceIdRef = useRef<string>('');
  const serverConfigRef = useRef<ServerConfigState>(DEFAULT_SERVER_CONFIG);
  const tokenRef = useRef<string | null>(readStoredResumeToken());
  const resumePendingRef = useRef(false);
  const resumeRetryTimerRef = useRef<number | null>(null);
  const resumeRetryCountRef = useRef(0);

  const storeToken = useCallback((token: string | null) => {
    tokenRef.current = token;
    try {
      if (token) {
        window.sessionStorage.setItem(RESUME_TOKEN_STORAGE_KEY, token);
      } else {
        window.sessionStorage.removeItem(RESUME_TOKEN_STORAGE_KEY);
      }
    } catch {
      // sessionStorage unavailable; token stays in memory only.
    }
  }, []);

  const clearResumeRetry = useCallback(() => {
    if (resumeRetryTimerRef.current !== null) {
      window.clearTimeout(resumeRetryTimerRef.current);
      resumeRetryTimerRef.current = null;
    }
    resumeRetryCountRef.current = 0;
  }, []);

  const scheduleResumeRetry = useCallback(() => {
    if (resumeRetryTimerRef.current !== null) {
      return true;
    }
    if (resumeRetryCountRef.current >= 10) {
      return false;
    }
    resumeRetryCountRef.current += 1;
    resumeRetryTimerRef.current = window.setTimeout(() => {
      resumeRetryTimerRef.current = null;
      const token = tokenRef.current;
      if (!token || !wsClient.isConnected()) {
        return;
      }
      resumePendingRef.current = true;
      wsClient.resumeSession(token);
    }, 500);
    return true;
  }, []);

  const clearLocalPairing = useCallback(() => {
    clearResumeRetry();
    sessionRef.current = null;
    fileTransferService.clearSession();
    setPairedPeer(null);
    setPeerOnline(false);
    codeRef.current = null;
    setShortCode(null);
    setShortCodeExpiry(null);
    storeToken(null);
  }, [clearResumeRetry, storeToken]);

  const establishPair = useCallback(
    (payload: PairEstablishedPayload, peerConnected = true) => {
      if (!payload?.sessionId || !payload.peer?.deviceId) {
        throw new Error('Invalid pairing response');
      }
      const previous = sessionRef.current;
      if (previous && previous.sessionId !== payload.sessionId) {
        fileTransferService.clearSession();
      }
      const peer: PairedPeer = {
        deviceId: payload.peer.deviceId,
        displayName: payload.peer.displayName || 'Unknown Device',
      };
      sessionRef.current = { sessionId: payload.sessionId, peer };
      fileTransferService.setSession(payload.sessionId, peer.deviceId);
      if (typeof payload.resumeToken === 'string' && payload.resumeToken) {
        storeToken(payload.resumeToken);
      }
      if (typeof payload.deviceId === 'string' && payload.deviceId) {
        deviceIdRef.current = payload.deviceId;
        localStorage.setItem('fastshare-relay-device-id', payload.deviceId);
        wsClient.setDeviceId(payload.deviceId);
      }
      clearResumeRetry();
      codeRef.current = null;
      setShortCode(null);
      setShortCodeExpiry(null);
      setPairedPeer(peer);
      setPeerOnline(peerConnected);
      setError(null);
      return sessionRef.current;
    },
    [storeToken]
  );

  const applyServerConfig = useCallback((raw: Partial<ServerHelloPayload> | null) => {
    if (!raw) {
      return;
    }
    const previous = serverConfigRef.current;
    const nextIdentity: IdentityInfo = raw.identity
      ? {
          mode: typeof raw.identity.mode === 'string' ? raw.identity.mode : 'off',
          authenticated: raw.identity.authenticated === true,
          account:
            typeof raw.identity.account === 'string' ? raw.identity.account : null,
        }
      : previous.identity;
    const nextAccountDiscoveryEnabled =
      typeof raw.accountDiscoveryEnabled === 'boolean'
        ? raw.accountDiscoveryEnabled
        : raw.identity
          ? raw.identity.authenticated === true
          : previous.accountDiscoveryEnabled;
    const next: ServerConfigState = {
      publicMode: typeof raw.publicMode === 'boolean' ? raw.publicMode : true,
      discoveryEnabled: raw.discoveryEnabled === true,
      pairing: {
        codeTtlMs:
          typeof raw.pairing?.codeTtlMs === 'number'
            ? raw.pairing.codeTtlMs
            : DEFAULT_PAIRING.codeTtlMs,
        maxAttempts:
          typeof raw.pairing?.maxAttempts === 'number'
            ? raw.pairing.maxAttempts
            : DEFAULT_PAIRING.maxAttempts,
        verifyWindowMs: raw.pairing?.verifyWindowMs,
      },
      disconnectGraceMs:
        typeof raw.disconnectGraceMs === 'number'
          ? raw.disconnectGraceMs
          : DEFAULT_DISCONNECT_GRACE_MS,
      identity: nextIdentity,
      accountDiscoveryEnabled: nextAccountDiscoveryEnabled,
    };
    serverConfigRef.current = next;
    setServerConfig(next);
  }, []);

  useEffect(() => {
    let active = true;
    deviceIdRef.current = localStorage.getItem('fastshare-relay-device-id') || generateUUID();
    localStorage.setItem('fastshare-relay-device-id', deviceIdRef.current);

    const unsubMessage = wsClient.onMessage((message) => {
      if (!active) {
        return;
      }
      switch (message.type) {
        case 'hello':
          clearResumeRetry();
          resumePendingRef.current = false;
          applyServerConfig(message.payload as ServerHelloPayload);
          setConnected(true);
          wsClient.register(deviceIdRef.current);
          break;
        case 'registered': {
          const payload = message.payload as {
            name?: string;
            deviceId?: string;
            discoveryEnabled?: boolean;
            disconnectGraceMs?: number;
            identity?: IdentityInfo;
            accountDiscoveryEnabled?: boolean;
          };
          setRegistered(true);
          if (typeof payload?.deviceId === 'string') {
            deviceIdRef.current = payload.deviceId;
            localStorage.setItem('fastshare-relay-device-id', payload.deviceId);
          }
          if (typeof payload?.name === 'string') {
            setOwnName(payload.name);
          }
          if (
            typeof payload?.disconnectGraceMs === 'number' ||
            payload?.identity ||
            typeof payload?.accountDiscoveryEnabled === 'boolean'
          ) {
            applyServerConfig({
              publicMode: serverConfigRef.current.publicMode,
              discoveryEnabled: serverConfigRef.current.discoveryEnabled,
              pairing: serverConfigRef.current.pairing,
              disconnectGraceMs:
                typeof payload?.disconnectGraceMs === 'number'
                  ? payload.disconnectGraceMs
                  : serverConfigRef.current.disconnectGraceMs,
              identity: payload?.identity,
              accountDiscoveryEnabled: payload?.accountDiscoveryEnabled,
            });
          }
          const config = serverConfigRef.current;
          if (config.discoveryEnabled || config.accountDiscoveryEnabled) {
            if (config.accountDiscoveryEnabled) {
              setDevicesLoading(true);
            }
            wsClient.getClients();
          } else {
            setClients([]);
            setDevicesLoading(false);
          }
          const token = tokenRef.current;
          if (token && !resumePendingRef.current) {
            resumePendingRef.current = true;
            wsClient.resumeSession(token);
          }
          break;
        }
        case 'client-list': {
          const payload = message.payload as { clients?: Client[] };
          setClients(Array.isArray(payload.clients) ? payload.clients : []);
          setDevicesLoading(false);
          break;
        }
        case 'short-code-generated': {
          const payload = message.payload as { shortCode: string; expiresAt: number };
          codeRef.current = payload.shortCode;
          setShortCode(payload.shortCode);
          setShortCodeExpiry(payload.expiresAt);
          break;
        }
        case 'short-code-revoked':
          codeRef.current = null;
          setShortCode(null);
          setShortCodeExpiry(null);
          break;
        case 'pair-established':
        case 'short-code-verified': {
          const payload = message.payload as PairEstablishedPayload;
          try {
            establishPair(payload);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Invalid pairing response');
          }
          break;
        }
        case 'pair-resumed': {
          const payload = message.payload as PairEstablishedPayload;
          resumePendingRef.current = false;
          if (typeof payload.disconnectGraceMs === 'number') {
            applyServerConfig({
              ...serverConfigRef.current,
              disconnectGraceMs: payload.disconnectGraceMs,
            });
          }
          try {
            establishPair(payload, payload.peerConnected !== false);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Invalid resume response');
          }
          break;
        }
        case 'peer-resumed': {
          const payload = message.payload as {
            sessionId?: string;
            peer?: { deviceId?: string; displayName?: string };
          };
          const session = sessionRef.current;
          if (session && payload.sessionId === session.sessionId) {
            const peer = payload.peer?.deviceId
              ? {
                  deviceId: payload.peer.deviceId,
                  displayName: payload.peer.displayName || session.peer.displayName,
                }
              : session.peer;
            sessionRef.current = { sessionId: session.sessionId, peer };
            fileTransferService.setSession(session.sessionId, peer.deviceId);
            setPairedPeer(peer);
            setPeerOnline(true);
            setError(null);
          }
          break;
        }
        case 'peer-disconnect': {
          const payload = message.payload as {
            sessionId?: string;
            from?: string;
            sessionRetained?: boolean;
          };
          const session = sessionRef.current;
          if (
            session &&
            (payload.sessionId === session.sessionId || payload.from === session.peer.deviceId)
          ) {
            if (payload.sessionRetained === true) {
              // Peer went offline; session is retained and waiting (no grace timer
              // starts until both peers are disconnected). Keep our resume token.
              fileTransferService.clearSession();
              setPeerOnline(false);
            } else {
              clearLocalPairing();
            }
          }
          break;
        }
        case 'text': {
          const payload = message.payload as {
            sessionId?: string;
            from?: string;
            fromName?: string;
            text?: string;
          };
          const session = sessionRef.current;
          if (
            !session ||
            payload.sessionId !== session.sessionId ||
            payload.from !== session.peer.deviceId ||
            typeof payload.text !== 'string'
          ) {
            break;
          }
          window.dispatchEvent(
            new CustomEvent('text-update', {
              detail: {
                content: payload.text,
                timestamp: Date.now(),
                from: payload.from,
                fromName: payload.fromName,
              },
            })
          );
          break;
        }
        case 'error': {
          const payload = message.payload as {
            code?: string;
            message?: string;
            originalType?: string;
          };
          if (payload?.originalType === 'peer-disconnect') {
            break;
          }
          if (payload?.originalType === 'resume-session') {
            resumePendingRef.current = false;
            if (payload.code === 'RESUME_ALREADY_ATTACHED') {
              if (!scheduleResumeRetry()) {
                setError(formatPairingError(payload, 'Session is already active'));
              }
              break;
            }
            clearLocalPairing();
            setError(formatPairingError(payload, 'Reconnect failed'));
            break;
          }
          setError(payload?.message || 'Relay error');
          break;
        }
      }
    });

    const unsubState = wsClient.onState((state) => {
      if (!active) {
        return;
      }
      if (state === 'open') {
        setConnected(true);
        return;
      }
      if (state === 'closed') {
        clearResumeRetry();
        setConnected(false);
        setRegistered(false);
        setClients([]);
        setDevicesLoading(false);
        setOwnName(null);
        if (sessionRef.current) {
          // Keep the session/token so the next connection can resume within
          // the server-side disconnect grace window.
          fileTransferService.clearSession();
          setPeerOnline(false);
        } else {
          clearLocalPairing();
        }
      }
    });

    wsClient.connect(deviceIdRef.current).catch((err) => {
      if (active) {
        setError(err instanceof Error ? err.message : 'Failed to connect to relay server');
      }
    });

    return () => {
      active = false;
      // Do not send peer-disconnect here: page unload/reload is a transient
      // disconnect and should be resumable. Explicit Unpair/Disconnect sends it.
      clearResumeRetry();
      unsubMessage();
      unsubState();
      wsClient.disconnect();
    };
  }, [applyServerConfig, clearLocalPairing, clearResumeRetry, establishPair, scheduleResumeRetry]);

  const generateShortCode = useCallback(async () => {
    try {
      setError(null);
      const result = await wsClient.generateShortCode();
      codeRef.current = result.shortCode;
      setShortCode(result.shortCode);
      setShortCodeExpiry(result.expiresAt);
      if (result.ttlMs || result.maxAttempts) {
        const next: ServerConfigState = {
          ...serverConfigRef.current,
          pairing: {
            ...serverConfigRef.current.pairing,
            codeTtlMs: result.ttlMs || serverConfigRef.current.pairing.codeTtlMs,
            maxAttempts: result.maxAttempts || serverConfigRef.current.pairing.maxAttempts,
          },
        };
        serverConfigRef.current = next;
        setServerConfig(next);
      }
      return result.shortCode;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to generate code';
      setError(message);
      throw err;
    }
  }, []);

  const revokeShortCode = useCallback(() => {
    const code = codeRef.current;
    codeRef.current = null;
    setShortCode(null);
    setShortCodeExpiry(null);
    wsClient.revokeShortCode(code || undefined).catch((err) => {
      setError(err instanceof Error ? err.message : 'Failed to revoke code');
    });
  }, []);

  const connectWithCode = useCallback(
    async (code: string) => {
      try {
        setError(null);
        const result = await wsClient.verifyShortCode(code.trim());
        establishPair(result);
      } catch (err) {
        setError(formatPairingError(err, 'Invalid short code'));
      }
    },
    [establishPair]
  );

  const pairWithDiscovered = useCallback(
    async (clientId: string) => {
      try {
        const config = serverConfigRef.current;
        if (!config.accountDiscoveryEnabled && !config.discoveryEnabled) {
          throw new Error('Discovery is disabled; pair with a one-time code');
        }
        setError(null);
        const result = config.accountDiscoveryEnabled
          ? await wsClient.accountConnect(clientId)
          : await wsClient.lanConnect(clientId);
        establishPair(result);
      } catch (err) {
        setError(formatPairingError(err, 'Pairing failed'));
      }
    },
    [establishPair]
  );

  const unpair = useCallback(() => {
    const session = sessionRef.current;
    if (session && wsClient.isConnected()) {
      wsClient.sendPeerDisconnect(session.sessionId, session.peer.deviceId);
    } else if (codeRef.current && wsClient.isConnected()) {
      wsClient.revokeShortCode(codeRef.current).catch(() => undefined);
    }
    clearLocalPairing();
  }, [clearLocalPairing]);

  const sendText = useCallback((text: string) => {
    const session = sessionRef.current;
    if (!session || !wsClient.isConnected()) {
      return;
    }
    wsClient.sendText(session.sessionId, session.peer.deviceId, text);
  }, []);

  const refreshClients = useCallback(() => {
    wsClient.getClients();
  }, []);

  return {
    connected,
    registered,
    clientId: pairedPeer?.deviceId ?? null,
    clientName: pairedPeer?.displayName ?? null,
    ownName,
    pairedPeer,
    peerOnline,
    clients,
    error,
    shortCode,
    shortCodeExpiry,
    publicMode: serverConfig.publicMode,
    discoveryEnabled: serverConfig.discoveryEnabled,
    pairingConfig: serverConfig.pairing,
    disconnectGraceMs: serverConfig.disconnectGraceMs,
    identity: serverConfig.identity,
    accountDiscoveryEnabled: serverConfig.accountDiscoveryEnabled,
    devicesLoading,
    refreshClients,
    pairWithDiscovered,
    connectWithCode,
    generateShortCode,
    revokeShortCode,
    unpair,
    sendText,
  };
}

function generateUUID(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
