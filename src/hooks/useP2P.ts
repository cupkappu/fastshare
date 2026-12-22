import { useState, useEffect, useCallback, useRef } from 'react';
import { signalClient } from '../services/signalClient';
import { P2PConnection, createP2PConnection } from '../services/p2pConnection';
import { p2pFileTransfer } from '../services/p2pFileTransfer';
import { p2pTextShare } from '../services/p2pTextShare';
import {
  IdentityInfo,
  PairEstablishedPayload,
  PairingConfig,
  ServerHelloPayload,
} from '../types';
import { formatPairingError } from '../utils/pairingErrors';

const RESUME_TOKEN_STORAGE_KEY = 'fastshare-p2p-resume-token';
const DEFAULT_DISCONNECT_GRACE_MS = 300000;

export interface P2PDevice {
  deviceId: string;
  displayName: string;
  status: 'online' | 'offline' | 'busy';
  lastSeenAt: number;
}

interface ActiveSession {
  sessionId: string;
  peer: P2PDevice;
  role: string;
}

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

function isOffererRole(role: string): boolean {
  return role === 'verifier' || role === 'initiator';
}

function readStoredResumeToken(): string | null {
  try {
    return window.sessionStorage.getItem(RESUME_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export interface UseP2PReturn {
  isConnected: boolean;
  hasSession: boolean;
  socketConnected: boolean;
  registered: boolean;
  peerOnline: boolean;
  remoteDevice: P2PDevice | null;
  discoveredDevices: P2PDevice[];
  shortCode: string | null;
  shortCodeExpiry: number | null;
  error: string | null;
  isConnecting: boolean;
  publicMode: boolean;
  discoveryEnabled: boolean;
  pairingConfig: PairingConfig;
  disconnectGraceMs: number;
  identity: IdentityInfo;
  accountDiscoveryEnabled: boolean;
  devicesLoading: boolean;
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
  const [hasSession, setHasSession] = useState(false);
  const [socketConnected, setSocketConnected] = useState(false);
  const [registered, setRegistered] = useState(false);
  const [peerOnline, setPeerOnline] = useState(false);
  const [remoteDevice, setRemoteDevice] = useState<P2PDevice | null>(null);
  const [discoveredDevices, setDiscoveredDevices] = useState<P2PDevice[]>([]);
  const [shortCode, setShortCode] = useState<string | null>(null);
  const [shortCodeExpiry, setShortCodeExpiry] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [serverConfig, setServerConfig] = useState<ServerConfigState>(DEFAULT_SERVER_CONFIG);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const connectionRef = useRef<P2PConnection | null>(null);
  const sessionRef = useRef<ActiveSession | null>(null);
  const deviceIdRef = useRef<string>('');
  const discoveredDevicesRef = useRef<P2PDevice[]>([]);
  const shortCodeRef = useRef<string | null>(null);
  const pendingIceCandidatesRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());
  const serverConfigRef = useRef<ServerConfigState>(DEFAULT_SERVER_CONFIG);
  const tokenRef = useRef<string | null>(readStoredResumeToken());
  const resumePendingRef = useRef(false);
  const resumeRetryTimerRef = useRef<number | null>(null);
  const resumeRetryCountRef = useRef(0);

  useEffect(() => {
    discoveredDevicesRef.current = discoveredDevices;
  }, [discoveredDevices]);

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

  const closeTransport = useCallback(() => {
    const connection = connectionRef.current;
    connectionRef.current = null;
    if (connection) {
      connection.close();
    }
    p2pTextShare.close();
    p2pFileTransfer.close();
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
      if (!token || !signalClient.isConnected()) {
        return;
      }
      resumePendingRef.current = true;
      signalClient.resumeSession(token);
    }, 500);
    return true;
  }, []);

  const clearPairing = useCallback(() => {
    clearResumeRetry();
    sessionRef.current = null;
    pendingIceCandidatesRef.current.clear();
    shortCodeRef.current = null;
    setShortCode(null);
    setShortCodeExpiry(null);
    storeToken(null);
    closeTransport();
    setIsConnected(false);
    setIsConnecting(false);
    setHasSession(false);
    setPeerOnline(false);
    setRemoteDevice(null);
  }, [clearResumeRetry, closeTransport, storeToken]);

  const enterWaiting = useCallback(() => {
    // Transient disconnect: keep the session identity and resume token, but
    // tear down transport so partial transfers fail visibly as before.
    pendingIceCandidatesRef.current.clear();
    closeTransport();
    setIsConnected(false);
    setIsConnecting(false);
    setPeerOnline(false);
  }, [closeTransport]);

  const establishPair = useCallback(
    (payload: PairEstablishedPayload, peerConnected = true): ActiveSession => {
      if (!payload?.sessionId || !payload.peer?.deviceId) {
        throw new Error('Invalid pairing response');
      }
      const peer: P2PDevice = {
        deviceId: payload.peer.deviceId,
        displayName: payload.peer.displayName || 'Unknown Device',
        status: peerConnected ? 'online' : 'offline',
        lastSeenAt: Date.now(),
      };

      const previous = sessionRef.current;
      if (previous && previous.sessionId !== payload.sessionId) {
        closeTransport();
        setIsConnected(false);
      }
      clearResumeRetry();
      pendingIceCandidatesRef.current.clear();
      shortCodeRef.current = null;
      setShortCode(null);
      setShortCodeExpiry(null);
      if (typeof payload.resumeToken === 'string' && payload.resumeToken) {
        storeToken(payload.resumeToken);
      }
      if (typeof payload.deviceId === 'string' && payload.deviceId) {
        deviceIdRef.current = payload.deviceId;
        localStorage.setItem('p2p-device-id', payload.deviceId);
        signalClient.setDeviceId(payload.deviceId);
      }
      const session: ActiveSession = {
        sessionId: payload.sessionId,
        peer,
        role: payload.role || 'generator',
      };
      sessionRef.current = session;
      setHasSession(true);
      setRemoteDevice(peer);
      setPeerOnline(peerConnected);
      setError(null);
      return session;
    },
    [clearResumeRetry, closeTransport, storeToken]
  );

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
            setPeerOnline(true);
            setError(null);
            return;
          }
          if (state === 'failed' || state === 'closed' || state === 'disconnected') {
            // Transient P2P transport loss: clear RTC/channels and show waiting,
            // but keep the session and resume token. Only explicit Disconnect/
            // Unpair sends peer-disconnect (immediate revoke); here we notify the
            // server to mark the session transport-waiting (T3 starts only when
            // both WebSockets disconnect).
            const currentSession = sessionRef.current;
            connectionRef.current = null;
            connection.close();
            p2pTextShare.close();
            p2pFileTransfer.close();
            pendingIceCandidatesRef.current.clear();
            if (currentSession && currentSession.sessionId === session.sessionId) {
              if (signalClient.isConnected()) {
                signalClient.sendTransportLost(
                  currentSession.sessionId,
                  currentSession.peer.deviceId,
                  `webrtc-${state}`
                );
              }
            }
            setIsConnected(false);
            setIsConnecting(false);
            setPeerOnline(false);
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
          signalClient.sendTransportLost(session.sessionId, session.peer.deviceId, 'offer-failed');
        }
        enterWaiting();
        setError(err instanceof Error ? err.message : 'Unknown error');
      }
    },
    [createConnection, enterWaiting]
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
    const previous = serverConfigRef.current;
    const nextIdentity: IdentityInfo = raw.identity
      ? {
          mode: typeof raw.identity.mode === 'string' ? raw.identity.mode : 'off',
          authenticated: raw.identity.authenticated === true,
          account: typeof raw.identity.account === 'string' ? raw.identity.account : null,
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
        if (signalClient.isConnected()) {
          signalClient.sendTransportLost(session.sessionId, session.peer.deviceId, 'offer-failed');
        }
        enterWaiting();
        setError(err instanceof Error ? err.message : 'Connection failed');
      }
    },
    [createConnection, enterWaiting]
  );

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
          clearResumeRetry();
          resumePendingRef.current = false;
          applyServerConfig(message.payload as ServerHelloPayload);
          break;
        case 'register-ack': {
          const payload = message.payload as {
            deviceId?: string;
            discoveryEnabled?: boolean;
            pairing?: PairingConfig;
            disconnectGraceMs?: number;
            identity?: IdentityInfo;
            accountDiscoveryEnabled?: boolean;
          };
          setRegistered(true);
          if (typeof payload?.deviceId === 'string') {
            deviceIdRef.current = payload.deviceId;
            localStorage.setItem('p2p-device-id', payload.deviceId);
          }
          if (
            payload?.pairing ||
            typeof payload?.disconnectGraceMs === 'number' ||
            payload?.identity ||
            typeof payload?.accountDiscoveryEnabled === 'boolean'
          ) {
            applyServerConfig({
              publicMode: serverConfigRef.current.publicMode,
              discoveryEnabled: payload.discoveryEnabled === true,
              pairing: payload.pairing || serverConfigRef.current.pairing,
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
            signalClient.discover();
          } else {
            discoveredDevicesRef.current = [];
            setDiscoveredDevices([]);
            setDevicesLoading(false);
          }
          const token = tokenRef.current;
          if (token && !resumePendingRef.current) {
            resumePendingRef.current = true;
            signalClient.resumeSession(token);
          }
          break;
        }
        case 'device-list': {
          const payload = message.payload as { devices?: P2PDevice[] };
          const devices = payload.devices;
          const nextDevices = Array.isArray(devices) ? devices : [];
          discoveredDevicesRef.current = nextDevices;
          setDiscoveredDevices(nextDevices);
          setDevicesLoading(false);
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
            const peerConnected = payload.peerConnected !== false;
            const session = establishPair(payload, peerConnected);
            if (peerConnected && isOffererRole(session.role)) {
              void startConnectionWithSession(session);
            }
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
            if (payload.peer?.deviceId) {
              const peer: P2PDevice = {
                ...session.peer,
                deviceId: payload.peer.deviceId,
                displayName: payload.peer.displayName || session.peer.displayName,
                status: 'online',
                lastSeenAt: Date.now(),
              };
              sessionRef.current = { ...session, peer };
              setRemoteDevice(peer);
            }
            setPeerOnline(true);
            setError(null);
            const currentSession = sessionRef.current;
            if (currentSession && isOffererRole(currentSession.role)) {
              void startConnectionWithSession(currentSession);
            }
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
          const payload = message.payload as {
            sessionId?: string;
            from?: string;
            sessionRetained?: boolean;
          };
          const session = sessionRef.current;
          if (
            session &&
            (payload.sessionId === session.sessionId ||
              payload.from === session.peer.deviceId)
          ) {
            if (payload.sessionRetained === true) {
              enterWaiting();
            } else {
              clearPairing();
            }
          }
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
            clearPairing();
            setError(formatPairingError(payload, 'Reconnect failed'));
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
      if (state === 'open') {
        setSocketConnected(true);
        return;
      }
      if (state === 'closed') {
        clearResumeRetry();
        setSocketConnected(false);
        setRegistered(false);
        discoveredDevicesRef.current = [];
        setDiscoveredDevices([]);
        setDevicesLoading(false);
        if (sessionRef.current) {
          enterWaiting();
        } else {
          clearPairing();
        }
      }
    });

    signalClient.connect(deviceIdRef.current).catch((err) => {
      if (active) {
        setError(err instanceof Error ? err.message : 'Failed to connect to signaling server');
      }
    });

    return () => {
      active = false;
      // Do not send peer-disconnect here: page unload/reload is a transient
      // disconnect and should be resumable. Explicit Disconnect sends it.
      clearResumeRetry();
      unsubMessage();
      unsubState();
      signalClient.disconnect();
    };
  }, [
    applyServerConfig,
    clearPairing,
    clearResumeRetry,
    enterWaiting,
    establishPair,
    handleIncomingAnswer,
    handleIncomingIceCandidate,
    handleIncomingOffer,
    scheduleResumeRetry,
    startConnectionWithSession,
  ]);

  const connect = useCallback(
    async (deviceId: string) => {
      try {
        const config = serverConfigRef.current;
        if (!config.accountDiscoveryEnabled && !config.discoveryEnabled) {
          throw new Error('Discovery is disabled; pair with a one-time code');
        }
        setIsConnecting(true);
        setError(null);
        const result = config.accountDiscoveryEnabled
          ? await signalClient.accountConnect(deviceId)
          : await signalClient.lanConnect(deviceId);
        const session = establishPair(result);
        await startConnectionWithSession(session);
      } catch (err) {
        setIsConnecting(false);
        setError(formatPairingError(err, 'Connection failed'));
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
        setError(formatPairingError(err, 'Invalid short code'));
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
    hasSession,
    socketConnected,
    registered,
    peerOnline,
    remoteDevice,
    discoveredDevices,
    shortCode,
    shortCodeExpiry,
    error,
    isConnecting,
    publicMode: serverConfig.publicMode,
    discoveryEnabled: serverConfig.discoveryEnabled,
    pairingConfig: serverConfig.pairing,
    disconnectGraceMs: serverConfig.disconnectGraceMs,
    identity: serverConfig.identity,
    accountDiscoveryEnabled: serverConfig.accountDiscoveryEnabled,
    devicesLoading,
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
