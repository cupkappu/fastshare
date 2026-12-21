import { useState, useEffect, useCallback, useRef } from 'react';
import { signalClient } from '../services/signalClient';
import { P2PConnection, createP2PConnection } from '../services/p2pConnection';
import { p2pFileTransfer } from '../services/p2pFileTransfer';
import { p2pTextShare } from '../services/p2pTextShare';

export interface P2PDevice {
  deviceId: string;
  displayName: string;
  status: 'online' | 'offline' | 'busy';
  lastSeenAt: number;
}

export interface UseP2PReturn {
  isConnected: boolean;
  remoteDevice: P2PDevice | null;
  discoveredDevices: P2PDevice[];
  shortCode: string | null;
  shortCodeExpiry: number | null;
  error: string | null;
  isConnecting: boolean;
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

  const connectionRef = useRef<P2PConnection | null>(null);
  const deviceIdRef = useRef<string>('');
  const discoveredDevicesRef = useRef<P2PDevice[]>([]);
  const pendingIceCandidatesRef = useRef<Map<string, RTCIceCandidateInit[]>>(new Map());

  useEffect(() => {
    discoveredDevicesRef.current = discoveredDevices;
  }, [discoveredDevices]);

  useEffect(() => {
    deviceIdRef.current = localStorage.getItem('p2p-device-id') || generateUUID();
    localStorage.setItem('p2p-device-id', deviceIdRef.current);

    const unsubMessage = signalClient.onMessage((message) => {
      switch (message.type) {
        case 'register-ack':
          signalClient.discover();
          break;
        case 'device-list': {
          const devices = (message.payload as { devices: P2PDevice[] }).devices || [];
          discoveredDevicesRef.current = devices;
          setDiscoveredDevices(devices);
          break;
        }
        case 'offer':
          void handleIncomingOffer(
            message.payload as { from: string; to: string; sdp: RTCSessionDescriptionInit }
          );
          break;
        case 'answer':
          void handleIncomingAnswer(
            message.payload as { from: string; sdp: RTCSessionDescriptionInit }
          );
          break;
        case 'ice-candidate':
          void handleIncomingIceCandidate(
            message.payload as { from: string; candidate: RTCIceCandidateInit }
          );
          break;
        case 'short-code-generated': {
          const scPayload = message.payload as { shortCode: string; expiresAt: number };
          setShortCode(scPayload.shortCode);
          setShortCodeExpiry(scPayload.expiresAt);
          break;
        }
        case 'peer-disconnect': {
          const payload = message.payload as { from: string; to: string };
          const connection = connectionRef.current;
          if (connection && connection.getRemoteDeviceId() === payload.from) {
            connectionRef.current = null;
            connection.close();
            p2pTextShare.close();
            p2pFileTransfer.close();
            setIsConnected(false);
            setIsConnecting(false);
            setRemoteDevice(null);
            setShortCode(null);
            setShortCodeExpiry(null);
          }
          break;
        }
        case 'error':
          setError((message.payload as { message: string }).message);
          break;
      }
    });

    signalClient.connect(deviceIdRef.current).catch((err) => {
      setError(err instanceof Error ? err.message : 'Failed to connect to signaling server');
    });

    return () => {
      unsubMessage();
      disconnect();
    };
  }, []);

  const handleIncomingOffer = async (payload: {
    from: string;
    to: string;
    sdp: RTCSessionDescriptionInit;
  }) => {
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

      const discovered = discoveredDevicesRef.current.find((device) => device.deviceId === payload.from);
      setRemoteDevice(
        discovered || {
          deviceId: payload.from,
          displayName: 'Unknown Device',
          status: 'online',
          lastSeenAt: Date.now()
        }
      );

      const connection = createP2PConnection(deviceIdRef.current, 'answerer', {
        onStateChange: (state) => {
          if (state === 'connected') {
            setIsConnected(true);
            setIsConnecting(false);
          } else if (state === 'failed' || state === 'closed' || state === 'disconnected') {
            setIsConnected(false);
            setIsConnecting(false);
            setRemoteDevice(null);
            p2pTextShare.close();
            p2pFileTransfer.close();
          }
        },
        onDataChannel: (_channel, label) => {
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
        onError: (err) => setError(err instanceof Error ? err.message : 'Unknown error')
      });

      connection.setRemoteDeviceId(payload.from);
      // Store before handling the offer so early ICE candidates are queued
      // instead of being dropped while setRemoteDescription is pending.
      connectionRef.current = connection;
      const queuedCandidates = pendingIceCandidatesRef.current.get(payload.from);
      pendingIceCandidatesRef.current.delete(payload.from);
      if (queuedCandidates) {
        for (const candidate of queuedCandidates) {
          await connection.addIceCandidate(candidate);
        }
      }
      const answer = await connection.handleOffer(payload.sdp);
      if (connectionRef.current !== connection) {
        return;
      }
      signalClient.sendAnswer(payload.from, answer);
    } catch (err) {
      if (connectionRef.current) {
        connectionRef.current.close();
        connectionRef.current = null;
      }
      p2pTextShare.close();
      p2pFileTransfer.close();
      setError(err instanceof Error ? err.message : 'Unknown error');
      setIsConnecting(false);
    }
  };

  const handleIncomingAnswer = async (payload: {
    from: string;
    sdp: RTCSessionDescriptionInit;
  }) => {
    try {
      if (connectionRef.current) {
        await connectionRef.current.handleAnswer(payload.sdp);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to handle answer');
    }
  };

  const handleIncomingIceCandidate = async (payload: {
    from: string;
    candidate: RTCIceCandidateInit;
  }) => {
    try {
      const connection = connectionRef.current;
      if (connection && connection.getRemoteDeviceId() === payload.from) {
        await connection.addIceCandidate(payload.candidate);
        return;
      }
      const queued = pendingIceCandidatesRef.current.get(payload.from) || [];
      queued.push(payload.candidate);
      pendingIceCandidatesRef.current.set(payload.from, queued);
    } catch (err) {
      console.warn('[useP2P] Failed to add ICE candidate:', err);
    }
  };

  const startConnection = useCallback(
    async (deviceId: string, deviceOverride?: P2PDevice) => {
      try {
        setIsConnecting(true);
        setError(null);

        const device =
          deviceOverride ||
          discoveredDevicesRef.current.find((candidate) => candidate.deviceId === deviceId) || {
            deviceId,
            displayName: 'Unknown Device',
            status: 'online' as const,
            lastSeenAt: Date.now()
          };
        setRemoteDevice(device);
        pendingIceCandidatesRef.current.delete(deviceId);

        const existing = connectionRef.current;
        if (existing) {
          connectionRef.current = null;
          existing.close();
          p2pTextShare.close();
          p2pFileTransfer.close();
        }

        const connection = createP2PConnection(deviceIdRef.current, 'offerer', {
          onStateChange: (state) => {
            if (state === 'connected') {
              setIsConnected(true);
              setIsConnecting(false);
            } else if (state === 'failed' || state === 'closed' || state === 'disconnected') {
              setIsConnected(false);
              setIsConnecting(false);
              setRemoteDevice(null);
              p2pTextShare.close();
              p2pFileTransfer.close();
            }
          },
          onDataChannel: (_channel, label) => {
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
          onError: (err) => setError(err instanceof Error ? err.message : 'Unknown error')
        });

        connection.setRemoteDeviceId(deviceId);
        connectionRef.current = connection;
        const offer = await connection.createOffer();
        if (connectionRef.current !== connection) {
          return;
        }
        signalClient.sendOffer(deviceId, offer);
      } catch (err) {
        if (connectionRef.current) {
          connectionRef.current.close();
          connectionRef.current = null;
        }
        p2pTextShare.close();
        p2pFileTransfer.close();
        setError(err instanceof Error ? err.message : 'Connection failed');
        setIsConnecting(false);
      }
    },
    []
  );

  const connect = useCallback(
    async (deviceId: string) => {
      await startConnection(deviceId);
    },
    [startConnection]
  );

  const connectWithCode = useCallback(
    async (code: string) => {
      try {
        setIsConnecting(true);
        setError(null);

        const result = await signalClient.verifyShortCode(code);
        const discovered = discoveredDevicesRef.current.find(
          (device) => device.deviceId === result.deviceId
        );
        const device =
          discovered || {
            deviceId: result.deviceId,
            displayName: result.displayName || 'Unknown Device',
            status: 'online' as const,
            lastSeenAt: Date.now()
          };
        await startConnection(result.deviceId, device);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Invalid short code');
        setIsConnecting(false);
      }
    },
    [startConnection]
  );

  const disconnect = useCallback(() => {
    const connection = connectionRef.current;
    const remoteId = connection?.getRemoteDeviceId() || null;
    connectionRef.current = null;
    if (remoteId && signalClient.isConnected()) {
      signalClient.sendPeerDisconnect(remoteId);
    }
    if (connection) {
      connection.close();
    }
    p2pTextShare.close();
    p2pFileTransfer.close();
    setIsConnected(false);
    setIsConnecting(false);
    setRemoteDevice(null);
    setShortCode(null);
    setShortCodeExpiry(null);
  }, []);

  const sendFile = useCallback(
    async (file: File) => {
      if (!connectionRef.current || !isConnected) {
        throw new Error('Not connected');
      }

      const sessionId = generateUUID();
      await p2pFileTransfer.sendFile(file, sessionId);
    },
    [isConnected]
  );

  const sendText = useCallback(
    (text: string) => {
      if (!isConnected) {
        console.warn('[useP2P] Cannot send text: not connected');
        return;
      }
      p2pTextShare.sendText(text);
    },
    [isConnected]
  );

  const generateShortCode = useCallback(async () => {
    const result = await signalClient.generateShortCode(deviceIdRef.current);
    return result.shortCode;
  }, []);

  const revokeShortCode = useCallback(() => {
    if (shortCode) {
      signalClient.revokeShortCode(shortCode);
      setShortCode(null);
      setShortCodeExpiry(null);
    }
  }, [shortCode]);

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
    connect,
    connectWithCode,
    disconnect,
    sendFile,
    sendText,
    generateShortCode,
    revokeShortCode,
    refreshDevices
  };
}

function generateUUID(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
