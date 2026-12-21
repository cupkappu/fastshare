import { useState, useCallback, useEffect, useRef } from 'react';
import { wsClient } from '../services/wsClient';
import { fileTransferService } from '../services/fileTransfer';
import { Client, PairedPeer, PairEstablishedPayload, PairingConfig, ServerHelloPayload } from '../types';

interface ServerConfigState {
  publicMode: boolean;
  discoveryEnabled: boolean;
  pairing: PairingConfig;
}

const DEFAULT_PAIRING: PairingConfig = {
  codeTtlMs: 120000,
  maxAttempts: 5,
};

const DEFAULT_SERVER_CONFIG: ServerConfigState = {
  publicMode: true,
  discoveryEnabled: false,
  pairing: DEFAULT_PAIRING,
};

export interface UseWebSocketReturn {
  connected: boolean;
  clientId: string | null;
  clientName: string | null;
  ownName: string | null;
  pairedPeer: PairedPeer | null;
  clients: Client[];
  error: string | null;
  shortCode: string | null;
  shortCodeExpiry: number | null;
  publicMode: boolean;
  discoveryEnabled: boolean;
  pairingConfig: PairingConfig;
  refreshClients: () => void;
  pairWithDiscovered: (clientId: string) => Promise<void>;
  connectWithCode: (shortCode: string) => Promise<void>;
  generateShortCode: () => Promise<string>;
  revokeShortCode: () => void;
  unpair: () => void;
  sendText: (text: string) => void;
}

export function useWebSocket(): UseWebSocketReturn {
  const [connected, setConnected] = useState(false);
  const [ownName, setOwnName] = useState<string | null>(null);
  const [pairedPeer, setPairedPeer] = useState<PairedPeer | null>(null);
  const [clients, setClients] = useState<Client[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [shortCode, setShortCode] = useState<string | null>(null);
  const [shortCodeExpiry, setShortCodeExpiry] = useState<number | null>(null);
  const [serverConfig, setServerConfig] = useState<ServerConfigState>(DEFAULT_SERVER_CONFIG);

  const sessionRef = useRef<{ sessionId: string; peer: PairedPeer } | null>(null);
  const codeRef = useRef<string | null>(null);
  const deviceIdRef = useRef<string>('');
  const serverConfigRef = useRef<ServerConfigState>(DEFAULT_SERVER_CONFIG);

  const clearLocalPairing = useCallback(() => {
    sessionRef.current = null;
    fileTransferService.clearSession();
    setPairedPeer(null);
    codeRef.current = null;
    setShortCode(null);
    setShortCodeExpiry(null);
  }, []);

  const establishPair = useCallback((payload: PairEstablishedPayload) => {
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
    codeRef.current = null;
    setShortCode(null);
    setShortCodeExpiry(null);
    setPairedPeer(peer);
    setError(null);
    return sessionRef.current;
  }, []);

  const applyServerConfig = useCallback((raw: Partial<ServerHelloPayload> | null) => {
    if (!raw) {
      return;
    }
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
          applyServerConfig(message.payload as ServerHelloPayload);
          setConnected(true);
          wsClient.register(deviceIdRef.current);
          break;
        case 'registered': {
          const payload = message.payload as {
            name?: string;
            deviceId?: string;
            discoveryEnabled?: boolean;
          };
          if (typeof payload?.deviceId === 'string') {
            deviceIdRef.current = payload.deviceId;
            localStorage.setItem('fastshare-relay-device-id', payload.deviceId);
          }
          if (typeof payload?.name === 'string') {
            setOwnName(payload.name);
          }
          if (payload?.discoveryEnabled || serverConfigRef.current.discoveryEnabled) {
            wsClient.getClients();
          } else {
            setClients([]);
          }
          break;
        }
        case 'client-list': {
          const payload = message.payload as { clients?: Client[] };
          setClients(Array.isArray(payload.clients) ? payload.clients : []);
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
        case 'peer-disconnect': {
          const payload = message.payload as { sessionId?: string; from?: string };
          const session = sessionRef.current;
          if (
            session &&
            (payload.sessionId === session.sessionId || payload.from === session.peer.deviceId)
          ) {
            clearLocalPairing();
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
          const payload = message.payload as { message?: string; originalType?: string };
          if (payload?.originalType === 'peer-disconnect') {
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
      if (state === 'closed') {
        setConnected(false);
        setClients([]);
        setOwnName(null);
        clearLocalPairing();
      }
    });

    wsClient.connect(deviceIdRef.current).catch((err) => {
      if (active) {
        setError(err instanceof Error ? err.message : 'Failed to connect to relay server');
      }
    });

    return () => {
      active = false;
      const session = sessionRef.current;
      if (session && wsClient.isConnected()) {
        wsClient.sendPeerDisconnect(session.sessionId, session.peer.deviceId, 'client-unmount');
      } else if (codeRef.current && wsClient.isConnected()) {
        wsClient.revokeShortCode(codeRef.current).catch(() => undefined);
      }
      clearLocalPairing();
      unsubMessage();
      unsubState();
      wsClient.disconnect();
    };
  }, [applyServerConfig, clearLocalPairing, establishPair]);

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
        setError(err instanceof Error ? err.message : 'Invalid short code');
      }
    },
    [establishPair]
  );

  const pairWithDiscovered = useCallback(
    async (clientId: string) => {
      try {
        if (!serverConfigRef.current.discoveryEnabled) {
          throw new Error('Discovery is disabled; pair with a one-time code');
        }
        setError(null);
        const result = await wsClient.lanConnect(clientId);
        establishPair(result);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Pairing failed');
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
    clientId: pairedPeer?.deviceId ?? null,
    clientName: pairedPeer?.displayName ?? null,
    ownName,
    pairedPeer,
    clients,
    error,
    shortCode,
    shortCodeExpiry,
    publicMode: serverConfig.publicMode,
    discoveryEnabled: serverConfig.discoveryEnabled,
    pairingConfig: serverConfig.pairing,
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
