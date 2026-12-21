import { useState, useEffect, useCallback, useRef } from 'react';
import { signalClient } from '../services/signalClient';
import { P2PConnection, createP2PConnection } from '../services/p2pConnection';
import { p2pFileTransfer } from '../services/p2pFileTransfer';
import { p2pTextShare } from '../services/p2pTextShare';
import {
  PairEstablishedPayload,
  PairingConfig,
  ServerHelloPayload,
} from '../types';

export interface P2PDevice {
  deviceId: string;
  displayName: string;
  status: 'online' | 'offline' | 'busy';
  lastSeenAt: number;
}

interface ActiveSession {
  sessionId: string;
  peer: P2PDevice;
}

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

export interface UseP2PReturn {
  isConnected: boolean;
  remoteDevice: P2PDevice | null;
  discoveredDevices: P2PDevice[];
  shortCode: string | null;
  shortCodeExpiry: number | null;
  error: string | null;
  isConnecting: boolean;
  publicMode: boolean;
  discoveryEnabled: boolean;
  pairingConfig: PairingConfig;
  connect: (deviceId: string) => Promise<void>;
  connectWithCode: (shortCode: string) => Promise<void>;
  disconnect: () => void;
  sendFile: (file: File) => Promise<void>;
  sendText: (text: string) => void;
  generateShortCode: () => Promise<string>;
  revokeShortCode: () => void;
  refreshDevices: () => void;
}

export function useP2P(): UseP2PReturn {
  const [isConnected, setIsConnected] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [remoteDevice, setRemoteDevice] = useState<P2PDevice | null>(null);
  const [discoveredDevices, setDiscoveredDevices] = useState<P2PDevice[]>([]);
  const [shortCode, setShortCode] = useState<string | null>(null);
  const [shortCodeExpiry, setShortCodeExpiry] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [serverConfig, setServerConfig] = useState<ServerConfigState>(DEFAULT_SERVER_CONFIG);

  const connectionRef = useRef<P2PConnection | null>(null);
  const sessionRef = useRef<ActiveSession | null>(null);
  const deviceIdRef = useRef<string>('');
  const discoveredDevicesRef = useRef<P2PDevice[]>([]);
  const shortCodeRef = useRef<string | null>(null);
  const pendingIceCandidatesRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const serverConfigRef = useRef<ServerConfigState>(DEFAULT_SERVER_CONFIG);

  useEffect(() => {
    discoveredDevicesRef.current = discoveredDevices;
  }, [discoveredDevices]);

  const closeTransport = useCallback(() => {
    const connection = connectionRef.current;
    connectionRef.current = null;
    if (connection) {
      connection.close();
    }
    p2pTextShare.close();
    p2pFileTransfer.close();
  }, []);

  const clearPairing = useCallback(() => {
    sessionRef.current = null;
    pendingIceCandidatesRef.current.clear();
    shortCodeRef.current = null;
    setShortCode(null);
    setShortCodeExpiry(null);
    closeTransport();
    setIsConnected(false);
    setIsConnecting(false);
    setRemoteDevice(null);
  }, [closeTransport]);

  const establishPair = useCallback((payload: PairEstablishedPayload): ActiveSession => {
    if (!payload?.sessionId || !payload.peer?.deviceId) {
      throw new Error('Invalid pairing response');
    }
    const peer: P2PDevice = {
      deviceId: payload.peer.deviceId,
      displayName: payload.peer.displayName || 'Unknown Device',
      status: 'online',
      lastSeenAt: Date.now(),
    };

    const previous = sessionRef.current;
    if (previous && previous.sessionId !== payload.sessionId) {
      closeTransport();
      setIsConnected(false);
    }
    pendingIceCandidatesRef.current.clear();
    shortCodeRef.current = null;
    setShortCode(null);
    setShortCodeExpiry(null);
    const session: ActiveSession = { sessionId: payload.sessionId, peer };
    sessionRef.current = session;
    setRemoteDevice(peer);
    setError(null);
    return session;
  }, [closeTransport]);

  const createConnection = useCallback(
    (role: 'offerer' | 'answerer', session: ActiveSession): P2PConnection => {
      let connection!: P2PConnection;
      connection = createP2PConnection(deviceIdRef.current, role, session.sessionId, {
        onStateChange: (state) => {
          if (connectionRef.current !== connection) {
            return;
          }
          if (state === 'connected') {
            setIsConnected(true);
            setIsConnecting(false);
            setError(null);
            return;
          }
          if (state === 'failed' || state === 'closed' || state === 'disconnected') {
            const currentSession = sessionRef.current;
            connectionRef.current = null;
            p2pTextShare.close();
            p2pFileTransfer.close();
            if (currentSession && currentSession.sessionId === session.sessionId) {
              if (signalClient.isConnected()) {
                signalClient.sendPeerDisconnect(
                  currentSession.sessionId,
                  currentSession.peer.deviceId,
                  'webrtc-closed'
                );
              }
              sessionRef.current = null;
              pendingIceCandidatesRef.current.clear();
              setRemoteDevice(null);
            }
            setIsConnected(false);
            setIsConnecting(false);
            if (state === 'failed') {
              setError('WebRTC connection failed');
            }
          }
        },
        onDataChannel: (_channel, label) => {
          if (connectionRef.current !== connection) {
            return;
          }
          if (label === 'control' || label === 'file') {
            const controlChannel = connection.getControlChannel();
            const fileChannel = connection.getFileChannel();
            if (controlChannel && fileChannel) {
              p2pFileTransfer.setChannels(controlChannel, fileChannel);
            }
          }
          if (label === 'text') {
            const textChannel = connection.getTextChannel();
            if (textChannel) {
              p2pTextShare.setChannel(textChannel);
            }
          }
        },
        onError: (err) => {
          if (connectionRef.current === connection) {
            setError(err instanceof Error ? err.message : 'Unknown error');
          }
        },
      });
      connection.setRemoteDeviceId(session.peer.deviceId);
      return connection;
    },
    []
  );

  const handleIncomingOffer = useCallback(
    async (payload: {
      sessionId: string;
      from: string;
      sdp: RTCSessionDescriptionInit;
    }) => {
      const session = sessionRef.current;
      if (
        !session ||
        session.sessionId !== payload.sessionId ||
        session.peer.deviceId !== payload.from ||
        !payload.sdp
      ) {
        return;
      }
      try {
        setIsConnecting(true);
        setError(null);
        const existing = connectionRef.current;
        if (existing) {
          connectionRef.current = null;
          existing.close();
          p2pTextShare.close();
          p2pFileTransfer.close();
        }

        const connection = createConnection('answerer', session);
        connectionRef.current = connection;

        const queueKey = `${session.sessionId}:${payload.from}`;
        const queuedCandidates = pendingIceCandidatesRef.current.get(queueKey);
        pendingIceCandidatesRef.current.delete(queueKey);
        if (queuedCandidates) {
          for (const candidate of queuedCandidates) {
            try {
              await connection.addIceCandidate(candidate);
            } catch (err) {
              console.warn('[useP2P] Failed to add queued ICE candidate:', err);
            }
          }
        }

        const answer = await connection.handleOffer(payload.sdp);
        if (connectionRef.current !== connection) {
          return;
        }
        signalClient.sendAnswer(session.sessionId, session.peer.deviceId, answer);
      } catch (err) {
        if (signalClient.isConnected()) {
          signalClient.sendPeerDisconnect(session.sessionId, session.peer.deviceId, 'offer-failed');
        }
        clearPairing();
        setError(err instanceof Error ? err.message : 'Unknown error');
      }
    },
    [clearPairing, createConnection]
  );

  const handleIncomingAnswer = useCallback(
    async (payload: { sessionId: string; from: string; sdp: RTCSessionDescriptionInit }) => {
      const session = sessionRef.current;
      const connection = connectionRef.current;
      if (
        !session ||
        !connection ||
        session.sessionId !== payload.sessionId ||
        connection.getRemoteDeviceId() !== payload.from
      ) {
        return;
      }
      try {
        await connection.handleAnswer(payload.sdp);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to handle answer');
      }
    },
    []
  );

  const handleIncomingIceCandidate = useCallback(
    async (payload: { sessionId: string; from: string; candidate: RTCIceCandidateInit }) => {
      const session = sessionRef.current;
      if (
        !session ||
        session.sessionId !== payload.sessionId ||
        session.peer.deviceId !== payload.from ||
        !payload.candidate
      ) {
        return;
      }
      const connection = connectionRef.current;
      if (connection && connection.getRemoteDeviceId() === payload.from) {
        try {
          await connection.addIceCandidate(payload.candidate);
        } catch (err) {
          console.warn('[useP2P] Failed to add ICE candidate:', err);
        }
        return;
      }
      const key = `${session.sessionId}:${payload.from}`;
      const queued = pendingIceCandidatesRef.current.get(key) || [];
      if (queued.length < 64) {
        queued.push(payload.candidate);
        pendingIceCandidatesRef.current.set(key, queued);
      }
    },
    []
  );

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
    deviceIdRef.current = localStorage.getItem('p2p-device-id') || generateUUID();
    localStorage.setItem('p2p-device-id', deviceIdRef.current);

    const unsubMessage = signalClient.onMessage((message) => {
      if (!active) {
        return;
      }
      switch (message.type) {
        case 'hello':
          applyServerConfig(message.payload as ServerHelloPayload);
          break;
        case 'register-ack': {
          const payload = message.payload as {
            deviceId?: string;
            discoveryEnabled?: boolean;
            pairing?: PairingConfig;
          };
          if (typeof payload?.deviceId === 'string') {
            deviceIdRef.current = payload.deviceId;
            localStorage.setItem('p2p-device-id', payload.deviceId);
          }
          if (payload?.pairing) {
            applyServerConfig({
              publicMode: serverConfigRef.current.publicMode,
              discoveryEnabled: payload.discoveryEnabled === true,
              pairing: payload.pairing,
            });
          }
          if (payload?.discoveryEnabled) {
            signalClient.discover();
          } else {
            discoveredDevicesRef.current = [];
            setDiscoveredDevices([]);
          }
          break;
        }
        case 'device-list': {
          const devices = (
            message.payload as { devices?: P2PDevice[] }
          ).devices;
          const nextDevices = Array.isArray(devices) ? devices : [];
          discoveredDevicesRef.current = nextDevices;
          setDiscoveredDevices(nextDevices);
          break;
        }
        case 'short-code-generated': {
          const payload = message.payload as {
            shortCode: string;
            expiresAt: number;
          };
          shortCodeRef.current = payload.shortCode;
          setShortCode(payload.shortCode);
          setShortCodeExpiry(payload.expiresAt);
          break;
        }
        case 'short-code-revoked':
          shortCodeRef.current = null;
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
        case 'offer':
          void handleIncomingOffer(
            message.payload as {
              sessionId: string;
              from: string;
              sdp: RTCSessionDescriptionInit;
            }
          );
          break;
        case 'answer':
          void handleIncomingAnswer(
            message.payload as {
              sessionId: string;
              from: string;
              sdp: RTCSessionDescriptionInit;
            }
          );
          break;
        case 'ice-candidate':
          void handleIncomingIceCandidate(
            message.payload as {
              sessionId: string;
              from: string;
              candidate: RTCIceCandidateInit;
            }
          );
          break;
        case 'peer-disconnect': {
          const payload = message.payload as { sessionId?: string; from?: string };
          const session = sessionRef.current;
          if (
            session &&
            (payload.sessionId === session.sessionId ||
              payload.from === session.peer.deviceId)
          ) {
            clearPairing();
          }
          break;
        }
        case 'error': {
          const payload = message.payload as { message?: string; originalType?: string };
          if (payload?.originalType === 'peer-disconnect') {
            break;
          }
          setError(payload?.message || 'Signaling error');
          break;
        }
      }
    });

    const unsubState = signalClient.onState((state) => {
      if (!active) {
        return;
      }
      if (state === 'closed') {
        clearPairing();
        discoveredDevicesRef.current = [];
        setDiscoveredDevices([]);
      }
    });

    signalClient.connect(deviceIdRef.current).catch((err) => {
      if (active) {
        setError(err instanceof Error ? err.message : 'Failed to connect to signaling server');
      }
    });

    return () => {
      active = false;
      const session = sessionRef.current;
      if (session && signalClient.isConnected()) {
        signalClient.sendPeerDisconnect(
          session.sessionId,
          session.peer.deviceId,
          'client-unmount'
        );
      } else if (shortCodeRef.current && signalClient.isConnected()) {
        signalClient.revokeShortCode(shortCodeRef.current).catch(() => undefined);
      }
      clearPairing();
      unsubMessage();
      unsubState();
      signalClient.disconnect();
    };
  }, [
    applyServerConfig,
    clearPairing,
    establishPair,
    handleIncomingAnswer,
    handleIncomingIceCandidate,
    handleIncomingOffer,
  ]);

  const startConnectionWithSession = useCallback(
    async (session: ActiveSession) => {
      try {
        setIsConnecting(true);
        setError(null);
        const existing = connectionRef.current;
        if (existing) {
          connectionRef.current = null;
          existing.close();
          p2pTextShare.close();
          p2pFileTransfer.close();
        }

        const connection = createConnection('offerer', session);
        connectionRef.current = connection;
        const offer = await connection.createOffer();
        if (connectionRef.current !== connection) {
          return;
        }
        signalClient.sendOffer(session.sessionId, session.peer.deviceId, offer);
      } catch (err) {
        if (connectionRef.current) {
          const connection = connectionRef.current;
          connectionRef.current = null;
          connection.close();
          p2pTextShare.close();
          p2pFileTransfer.close();
        }
        if (signalClient.isConnected()) {
          signalClient.sendPeerDisconnect(session.sessionId, session.peer.deviceId, 'offer-failed');
        }
        clearPairing();
        setIsConnecting(false);
        setError(err instanceof Error ? err.message : 'Connection failed');
      }
    },
    [clearPairing, createConnection]
  );

  const connect = useCallback(
    async (deviceId: string) => {
      try {
        if (!serverConfigRef.current.discoveryEnabled) {
          throw new Error('Discovery is disabled; pair with a one-time code');
        }
        setIsConnecting(true);
        setError(null);
        const result = await signalClient.lanConnect(deviceId);
        const session = establishPair(result);
        await startConnectionWithSession(session);
      } catch (err) {
        setIsConnecting(false);
        setError(err instanceof Error ? err.message : 'Connection failed');
      }
    },
    [establishPair, startConnectionWithSession]
  );

  const connectWithCode = useCallback(
    async (code: string) => {
      try {
        setIsConnecting(true);
        setError(null);
        const result = await signalClient.verifyShortCode(code.trim());
        const session = establishPair(result);
        await startConnectionWithSession(session);
      } catch (err) {
        setIsConnecting(false);
        setError(err instanceof Error ? err.message : 'Invalid short code');
      }
    },
    [establishPair, startConnectionWithSession]
  );

  const disconnect = useCallback(() => {
    const session = sessionRef.current;
    if (session && signalClient.isConnected()) {
      signalClient.sendPeerDisconnect(session.sessionId, session.peer.deviceId);
    } else if (shortCodeRef.current && signalClient.isConnected()) {
      signalClient.revokeShortCode(shortCodeRef.current).catch(() => undefined);
    }
    clearPairing();
  }, [clearPairing]);

  const sendFile = useCallback(
    async (file: File) => {
      const connection = connectionRef.current;
      const session = sessionRef.current;
      if (!connection || !session || !isConnected) {
        throw new Error('Not connected');
      }
      await p2pFileTransfer.sendFile(file, session.sessionId);
    },
    [isConnected]
  );

  const sendText = useCallback(
    (text: string) => {
      if (!isConnected || !connectionRef.current) {
        console.warn('[useP2P] Cannot send text: not connected');
        return;
      }
      p2pTextShare.sendText(text);
    },
    [isConnected]
  );

  const generateShortCode = useCallback(async () => {
    try {
      setError(null);
      const result = await signalClient.generateShortCode();
      shortCodeRef.current = result.shortCode;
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
    const code = shortCodeRef.current;
    shortCodeRef.current = null;
    setShortCode(null);
    setShortCodeExpiry(null);
    signalClient.revokeShortCode(code || undefined).catch((err) => {
      setError(err instanceof Error ? err.message : 'Failed to revoke code');
    });
  }, []);

  const refreshDevices = useCallback(() => {
    signalClient.discover();
  }, []);

  return {
    isConnected,
    remoteDevice,
    discoveredDevices,
    shortCode,
    shortCodeExpiry,
    error,
    isConnecting,
    publicMode: serverConfig.publicMode,
    discoveryEnabled: serverConfig.discoveryEnabled,
    pairingConfig: serverConfig.pairing,
    connect,
    connectWithCode,
    disconnect,
    sendFile,
    sendText,
    generateShortCode,
    revokeShortCode,
    refreshDevices,
  };
}

function generateUUID(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
