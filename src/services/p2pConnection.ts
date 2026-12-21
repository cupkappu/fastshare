import { signalClient } from './signalClient';

const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
];

type ConnectionState = 'new' | 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';

export interface P2PConnectionEvents {
  onStateChange: (state: ConnectionState) => void;
  onDataChannel: (channel: RTCDataChannel, label: string) => void;
  onError: (error: Error) => void;
}

export class P2PConnection {
  private peerConnection: RTCPeerConnection | null = null;
  private remoteDeviceId: string | null = null;
  private sessionId: string;
  private role: 'offerer' | 'answerer';
  private state: ConnectionState = 'new';
  private events: P2PConnectionEvents;
  private controlChannel: RTCDataChannel | null = null;
  private fileChannel: RTCDataChannel | null = null;
  private textChannel: RTCDataChannel | null = null;
  private iceCandidatesQueue: RTCIceCandidateInit[] = [];

  constructor(
    _localDeviceId: string,
    role: 'offerer' | 'answerer',
    sessionId: string,
    events: P2PConnectionEvents
  ) {
    this.role = role;
    this.sessionId = sessionId;
    this.events = events;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    if (!this.peerConnection) {
      this.createPeerConnection();
    }

    const offer = await this.peerConnection!.createOffer();
    await this.peerConnection!.setLocalDescription(offer);
    return offer;
  }

  async handleOffer(sdp: RTCSessionDescriptionInit): Promise<RTCSessionDescriptionInit> {
    if (!this.peerConnection) {
      this.createPeerConnection();
    }

    await this.peerConnection!.setRemoteDescription(sdp);

    for (const candidate of this.iceCandidatesQueue) {
      try {
        await this.peerConnection!.addIceCandidate(candidate);
      } catch (error) {
        console.warn('[P2PConnection] Failed to add queued ICE candidate:', error);
      }
    }
    this.iceCandidatesQueue = [];

    const answer = await this.peerConnection!.createAnswer();
    await this.peerConnection!.setLocalDescription(answer);
    return answer;
  }

  async handleAnswer(sdp: RTCSessionDescriptionInit): Promise<void> {
    if (!this.peerConnection) {
      console.warn('[P2PConnection] No peer connection to handle answer');
      return;
    }

    const state = this.peerConnection.signalingState;
    console.log('[P2PConnection] handleAnswer, signaling state:', state);

    if (state === 'stable') {
      console.log('[P2PConnection] Connection already stable, ignoring answer');
      return;
    }

    if (state === 'closed') {
      console.warn('[P2PConnection] Connection closed, cannot process answer');
      return;
    }

    try {
      await this.peerConnection.setRemoteDescription(sdp);

      for (const candidate of this.iceCandidatesQueue) {
        try {
          await this.peerConnection.addIceCandidate(candidate);
        } catch (e) {
          console.warn('[P2PConnection] Failed to add queued ICE candidate:', e);
        }
      }
      this.iceCandidatesQueue = [];
    } catch (error) {
      console.error('[P2PConnection] Failed to set remote description:', error);
      throw error;
    }
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    if (!this.peerConnection) {
      this.iceCandidatesQueue.push(candidate);
      return;
    }

    if (this.peerConnection.remoteDescription) {
      await this.peerConnection.addIceCandidate(candidate);
    } else {
      this.iceCandidatesQueue.push(candidate);
    }
  }

  setRemoteDeviceId(deviceId: string) {
    this.remoteDeviceId = deviceId;
  }

  getRemoteDeviceId(): string | null {
    return this.remoteDeviceId;
  }

  getState(): ConnectionState {
    return this.state;
  }

  close() {
    const wasClosed = this.state === 'closed';
    if (this.controlChannel) {
      this.controlChannel.close();
      this.controlChannel = null;
    }
    if (this.fileChannel) {
      this.fileChannel.close();
      this.fileChannel = null;
    }
    if (this.textChannel) {
      this.textChannel.close();
      this.textChannel = null;
    }
    if (this.peerConnection) {
      this.peerConnection.close();
      this.peerConnection = null;
    }
    this.state = 'closed';
    if (!wasClosed) {
      this.events.onStateChange('closed');
    }
  }

  private createPeerConnection() {
    this.peerConnection = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    this.peerConnection.onicecandidate = (event) => {
      if (event.candidate && this.remoteDeviceId) {
        signalClient.sendIceCandidate(
          this.sessionId,
          this.remoteDeviceId,
          event.candidate.toJSON()
        );
      }
    };

    this.peerConnection.onconnectionstatechange = () => {
      const state = this.peerConnection?.connectionState || 'new';
      console.log('[P2PConnection] Connection state:', state);

      switch (state) {
        case 'connecting':
          this.state = 'connecting';
          this.events.onStateChange('connecting');
          break;
        case 'connected':
          this.state = 'connected';
          this.events.onStateChange('connected');
          break;
        case 'disconnected':
          this.state = 'disconnected';
          this.events.onStateChange('disconnected');
          break;
        case 'failed':
          this.state = 'failed';
          this.events.onStateChange('failed');
          this.events.onError(new Error('WebRTC connection failed'));
          break;
        case 'closed':
          this.state = 'closed';
          this.events.onStateChange('closed');
          break;
      }
    };

    this.peerConnection.oniceconnectionstatechange = () => {
      console.log('[P2PConnection] ICE connection state:', this.peerConnection?.iceConnectionState);
    };

    this.peerConnection.ondatachannel = (event) => {
      const channel = event.channel;
      const label = channel.label;

      console.log('[P2PConnection] Incoming data channel:', label);

      if (label === 'control') {
        this.controlChannel = channel;
        this.setupDataChannel(channel, 'control');
      } else if (label === 'file') {
        this.fileChannel = channel;
        this.setupDataChannel(channel, 'file');
      } else if (label === 'text') {
        this.textChannel = channel;
        this.setupDataChannel(channel, 'text');
      }

      this.events.onDataChannel(channel, label);
    };

    if (this.role === 'offerer') {
      this.createDataChannels();
    }
  }

  private createDataChannels() {
    this.controlChannel = this.peerConnection!.createDataChannel('control', {
      ordered: true
    });
    this.fileChannel = this.peerConnection!.createDataChannel('file', {
      ordered: true
    });
    this.textChannel = this.peerConnection!.createDataChannel('text', {
      ordered: true
    });

    const channels: Array<[RTCDataChannel, string]> = [
      [this.controlChannel, 'control'],
      [this.fileChannel, 'file'],
      [this.textChannel, 'text']
    ];
    for (const [channel, label] of channels) {
      this.setupDataChannel(channel, label);
    }
    // Locally-created channels do not fire `ondatachannel`; notify consumers so
    // the offerer wires file/text handlers exactly like the answerer.
    for (const [channel, label] of channels) {
      this.events.onDataChannel(channel, label);
    }

    console.log('[P2PConnection] Data channels created');
  }

  private setupDataChannel(channel: RTCDataChannel, label: string) {
    if (label === 'file') {
      channel.binaryType = 'arraybuffer';
    }

    channel.onopen = () => {
      console.log(`[P2PConnection] Data channel '${label}' opened`);
    };

    channel.onclose = () => {
      console.log(`[P2PConnection] Data channel '${label}' closed`);
    };

    channel.onerror = (error) => {
      console.error(`[P2PConnection] Data channel '${label}' error:`, error);
      if (channel.readyState !== 'closed') {
        this.events.onError(new Error(`Data channel error: ${label}`));
      }
    };

    channel.onmessage = (_event) => {
      // Messages are handled by P2PFileTransfer / P2PTextShare once wired.
      console.log(`[P2PConnection] Data channel '${label}' message received`);
    };
  }

  getControlChannel(): RTCDataChannel | null {
    return this.controlChannel;
  }

  getFileChannel(): RTCDataChannel | null {
    return this.fileChannel;
  }

  getTextChannel(): RTCDataChannel | null {
    return this.textChannel;
  }
}

export function createP2PConnection(
  localDeviceId: string,
  role: 'offerer' | 'answerer',
  sessionId: string,
  events: P2PConnectionEvents
): P2PConnection {
  return new P2PConnection(localDeviceId, role, sessionId, events);
}
