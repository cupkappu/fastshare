import { useState, useEffect, useCallback, useRef } from 'react';
import { useWebSocket } from './hooks/useWebSocket';
import { useP2P } from './hooks/useP2P';
import { DeviceList } from './components/DeviceList';
import { FileSelector } from './components/FileSelector';
import { TransferProgress } from './components/TransferProgress';
import { ConnectionStatus } from './components/ConnectionStatus';
import { SharedTextBox } from './components/SharedTextBox';
import { PairingPanel } from './components/PairingPanel';
import { fileTransferService } from './services/fileTransfer';
import { detectCryptoCapabilities } from './utils/sha256';
import { FileTransfer, TransferMode } from './types';

export default function App() {
  const {
    connected: relaySocketConnected,
    registered: relayRegistered,
    pairedPeer: relayPeer,
    peerOnline: relayPeerOnline,
    clients: relayClients,
    error: relayError,
    shortCode: relayShortCode,
    shortCodeExpiry: relayShortCodeExpiry,
    publicMode: relayPublicMode,
    discoveryEnabled: relayDiscoveryEnabled,
    pairingConfig: relayPairingConfig,
    disconnectGraceMs: relayDisconnectGraceMs,
    identity: relayIdentity,
    accountDiscoveryEnabled: relayAccountDiscoveryEnabled,
    devicesLoading: relayDevicesLoading,
    refreshClients,
    pairWithDiscovered: pairRelayWithDiscovered,
    connectWithCode: relayConnectWithCode,
    generateShortCode: relayGenerateShortCode,
    revokeShortCode: relayRevokeShortCode,
    unpair: relayUnpair,
    sendText: sendRelayText,
  } = useWebSocket();

  const {
    isConnected: p2pConnected,
    isConnecting: p2pConnecting,
    hasSession: p2pHasSession,
    socketConnected: p2pSocketConnected,
    registered: p2pRegistered,
    peerOnline: p2pPeerOnline,
    remoteDevice,
    discoveredDevices,
    shortCode: p2pShortCode,
    shortCodeExpiry: p2pShortCodeExpiry,
    error: p2pError,
    publicMode: p2pPublicMode,
    discoveryEnabled: p2pDiscoveryEnabled,
    pairingConfig: p2pPairingConfig,
    disconnectGraceMs: p2pDisconnectGraceMs,
    identity: p2pIdentity,
    accountDiscoveryEnabled: p2pAccountDiscoveryEnabled,
    devicesLoading: p2pDevicesLoading,
    connect: connectP2PDevice,
    connectWithCode: p2pConnectWithCode,
    disconnect: p2pDisconnect,
    sendFile: p2pSendFile,
    sendText,
    generateShortCode: p2pGenerateShortCode,
    revokeShortCode: p2pRevokeShortCode,
    refreshDevices,
  } = useP2P();

  const [transfers, setTransfers] = useState<FileTransfer[]>([]);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [mode, setMode] = useState<TransferMode>('relay');
  const [shortCodeInput, setShortCodeInput] = useState('');
  const [showShortCodeModal, setShowShortCodeModal] = useState(false);
  const [pendingPair, setPendingPair] = useState<PendingPair | null>(() =>
    readPairFromHash()
  );
  const pairSubmitStartedRef = useRef(false);
  const qrSessionsClearedRef = useRef(false);

  const cryptoCapabilities = detectCryptoCapabilities();

  const relayConnected = relaySocketConnected && !!relayPeer && relayPeerOnline;
  const modePublicMode = mode === 'relay' ? relayPublicMode : p2pPublicMode;
  const modeDiscoveryEnabled = mode === 'relay' ? relayDiscoveryEnabled : p2pDiscoveryEnabled;
  const modePairingConfig = mode === 'relay' ? relayPairingConfig : p2pPairingConfig;
  const modeDisconnectGraceMs =
    mode === 'relay' ? relayDisconnectGraceMs : p2pDisconnectGraceMs;
  const modeRegistered = mode === 'relay' ? relayRegistered : p2pRegistered;
  const modeIdentity = mode === 'relay' ? relayIdentity : p2pIdentity;
  const modeAccountDiscoveryEnabled =
    mode === 'relay' ? relayAccountDiscoveryEnabled : p2pAccountDiscoveryEnabled;

  useEffect(() => {
    if (!pendingPair || qrSessionsClearedRef.current) {
      return;
    }
    qrSessionsClearedRef.current = true;
    // Opening a QR pairing link is an explicit new-pairing intent. Clear any
    // existing session/token in BOTH modes before the hooks can auto-resume
    // them, so a full-page reload with a QR URL cannot leave two live sessions.
    relayUnpair();
    p2pDisconnect();
  }, [pendingPair, relayUnpair, p2pDisconnect]);

  useEffect(() => {
    if (pendingPair?.mode && pendingPair.mode !== mode) {
      // QR carries the endpoint mode; switch UI/endpoint before auto-submit so
      // the code is never sent to the wrong WebSocket endpoint.
      setMode(pendingPair.mode);
    }
  }, [pendingPair, mode]);

  useEffect(() => {
    if (!pendingPair || pairSubmitStartedRef.current) {
      return;
    }
    if (pendingPair.mode && pendingPair.mode !== mode) {
      return;
    }
    if (!modeRegistered) {
      return;
    }
    pairSubmitStartedRef.current = true;
    const { code } = pendingPair;
    void (async () => {
      try {
        if (mode === 'relay') {
          await relayConnectWithCode(code);
        } else {
          await p2pConnectWithCode(code);
        }
      } finally {
        clearPairFragment();
        setPendingPair(null);
      }
    })();
  }, [pendingPair, modeRegistered, mode, relayConnectWithCode, p2pConnectWithCode]);

  useEffect(() => {
    const handleFileIncoming = ((event: CustomEvent) => {
      const { transferId, fromName, fileName, fileSize, fileType: incomingFileType, mimeType } =
        event.detail;
      setTransfers((prev) => {
        if (prev.some((t) => t.transferId === transferId)) {
          console.log('[App] Ignoring duplicate file-incoming for:', transferId);
          return prev;
        }
        return [
          ...prev,
          {
            transferId,
            fileName,
            fileSize,
            fileType: mimeType || incomingFileType || '',
            progress: 0,
            status: 'transferring',
            direction: 'incoming',
            from: fromName,
          },
        ];
      });
    }) as EventListener;

    const handleFileProgress = ((event: CustomEvent) => {
      const { transferId, progress } = event.detail;
      setTransfers((prev) =>
        prev.map((t) => (t.transferId === transferId ? { ...t, progress } : t))
      );
    }) as EventListener;

    const handleFileComplete = ((event: CustomEvent) => {
      const { transferId, blob, fileName } = event.detail;
      setTransfers((prev) =>
        prev.map((t) =>
          t.transferId === transferId
            ? { ...t, status: 'complete', progress: 1, error: undefined }
            : t
        )
      );

      if (blob) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName || 'download';
        a.click();
        URL.revokeObjectURL(url);
      }
    }) as EventListener;

    const handleFileFailed = ((event: CustomEvent) => {
      const { transferId, error: failure } = event.detail;
      setTransfers((prev) =>
        prev.map((t) =>
          t.transferId === transferId
            ? { ...t, status: 'error', error: failure || 'Transfer failed' }
            : t
        )
      );
    }) as EventListener;

    const handleTransferFailed = ((event: CustomEvent) => {
      const { transferId, fileName, error: failure } = event.detail;
      setTransfers((prev) =>
        prev.map((t) =>
          t.transferId === transferId ||
          (fileName && t.fileName === fileName && t.status === 'transferring')
            ? { ...t, status: 'error', error: failure || 'Transfer failed' }
            : t
        )
      );
    }) as EventListener;

    window.addEventListener('file-incoming', handleFileIncoming);
    window.addEventListener('file-progress', handleFileProgress);
    window.addEventListener('file-complete', handleFileComplete);
    window.addEventListener('file-failed', handleFileFailed);
    window.addEventListener('transfer-failed', handleTransferFailed);

    const handleLocalTextUpdate = ((event: CustomEvent) => {
      const { content } = event.detail;
      if (mode === 'p2p') {
        sendText(content);
      } else {
        sendRelayText(content);
      }
    }) as EventListener;

    window.addEventListener('local-text-update', handleLocalTextUpdate);

    return () => {
      window.removeEventListener('file-incoming', handleFileIncoming);
      window.removeEventListener('file-progress', handleFileProgress);
      window.removeEventListener('file-complete', handleFileComplete);
      window.removeEventListener('file-failed', handleFileFailed);
      window.removeEventListener('transfer-failed', handleTransferFailed);
      window.removeEventListener('local-text-update', handleLocalTextUpdate);
    };
  }, [sendText, sendRelayText, mode]);

  const handleRelayFileSelect = useCallback(
    (file: File) => {
      if (!relayPeer) {
        alert('请先通过一次性配对码连接设备');
        return;
      }
      setSelectedFile(file);

      const transferId = `transfer-${Date.now()}`;
      setTransfers((prev) => [
        ...prev,
        {
          transferId,
          fileName: file.name,
          fileSize: file.size,
          fileType: file.type,
          progress: 0,
          status: 'transferring',
          direction: 'outgoing',
          to: relayPeer.deviceId,
        },
      ]);

      fileTransferService
        .sendFile(relayPeer.deviceId, file)
        .then(() => {
          setTransfers((prev) =>
            prev.map((t) =>
              t.transferId === transferId ? { ...t, status: 'complete', progress: 1 } : t
            )
          );
        })
        .catch((err) => {
          setTransfers((prev) =>
            prev.map((t) =>
              t.transferId === transferId
                ? {
                    ...t,
                    status: 'error',
                    error: err instanceof Error ? err.message : 'Transfer failed',
                  }
                : t
            )
          );
        });

      setSelectedFile(null);
    },
    [relayPeer]
  );

  const handleP2PFileSelect = useCallback(
    async (file: File) => {
      const transferId = `transfer-${Date.now()}`;
      try {
        setTransfers((prev) => [
          ...prev,
          {
            transferId,
            fileName: file.name,
            fileSize: file.size,
            fileType: file.type,
            progress: 0,
            status: 'transferring',
            direction: 'outgoing',
            to: remoteDevice?.deviceId,
          },
        ]);

        await p2pSendFile(file);
        setTransfers((prev) =>
          prev.map((t) =>
            t.transferId === transferId ? { ...t, status: 'complete', progress: 1 } : t
          )
        );
      } catch (err) {
        setTransfers((prev) =>
          prev.map((t) =>
            t.transferId === transferId
              ? {
                  ...t,
                  status: 'error',
                  error: err instanceof Error ? err.message : 'Transfer failed',
                }
              : t
          )
        );
      }
    },
    [p2pSendFile, remoteDevice]
  );

  const handleFileSelect = useCallback(
    (file: File) => {
      if (mode === 'relay') {
        handleRelayFileSelect(file);
      } else {
        handleP2PFileSelect(file);
      }
    },
    [mode, handleRelayFileSelect, handleP2PFileSelect]
  );

  const handleGenerateCode = async () => {
    try {
      if (mode === 'relay') {
        await relayGenerateShortCode();
      } else {
        await p2pGenerateShortCode();
      }
    } catch (err) {
      console.error('Failed to generate short code:', err);
    }
  };

  const handleRevokeCode = () => {
    if (mode === 'relay') {
      relayRevokeShortCode();
    } else {
      p2pRevokeShortCode();
    }
  };

  const handleConnectWithCode = async () => {
    const code = shortCodeInput.trim();
    if (!code) {
      return;
    }
    if (mode === 'relay') {
      await relayConnectWithCode(code);
    } else {
      await p2pConnectWithCode(code);
    }
    setShortCodeInput('');
    setShowShortCodeModal(false);
  };

  const handleModeSwitch = (newMode: TransferMode) => {
    if (newMode === mode) {
      return;
    }
    if (mode === 'relay') {
      relayUnpair();
    } else {
      p2pDisconnect();
    }
    setMode(newMode);
    if (newMode === 'p2p') {
      refreshDevices();
    } else if (relayDiscoveryEnabled) {
      refreshClients();
    }
  };

  const currentError = mode === 'relay' ? relayError : p2pError;
  const currentConnected = mode === 'relay' ? relayConnected : p2pConnected;
  const currentConnecting = mode === 'relay' ? false : p2pConnecting;
  const currentShortCode = mode === 'relay' ? relayShortCode : p2pShortCode;
  const currentShortCodeExpiry =
    mode === 'relay' ? relayShortCodeExpiry : p2pShortCodeExpiry;

  let sessionState: 'idle' | 'connecting' | 'connected' | 'waiting' | 'reconnecting' = 'idle';
  if (mode === 'relay') {
    if (relayConnected) {
      sessionState = 'connected';
    } else if (relayPeer) {
      sessionState = relaySocketConnected ? 'waiting' : 'reconnecting';
    }
  } else if (p2pConnected) {
    sessionState = 'connected';
  } else if (p2pHasSession) {
    if (!p2pSocketConnected) {
      sessionState = 'reconnecting';
    } else if (p2pConnecting || p2pPeerOnline) {
      sessionState = 'connecting';
    } else {
      sessionState = 'waiting';
    }
  }
  const connectionStatusText =
    sessionState === 'connected'
      ? 'Connected'
      : sessionState === 'connecting'
        ? 'Connecting...'
        : sessionState === 'waiting'
          ? 'Waiting for peer'
          : sessionState === 'reconnecting'
            ? 'Reconnecting...'
            : currentConnecting
              ? 'Connecting...'
              : 'Disconnected';
  const graceSeconds = Math.max(0, Math.round(modeDisconnectGraceMs / 1000));
  const graceNote =
    graceSeconds > 0
      ? `Reconnect grace: ${graceSeconds}s after both devices disconnect.`
      : 'Reconnect grace disabled (0s); pair again if the peer does not return.';

  const showContextNotice = !cryptoCapabilities.isSecureContext || !cryptoCapabilities.hasWebCrypto;
  const contextNotice = !cryptoCapabilities.isSecureContext
    ? `当前通过非安全 HTTP 上下文访问：${
        cryptoCapabilities.hasWebCrypto
          ? ''
          : '浏览器未提供 Web Crypto，文件校验将使用本地打包的 SHA-256 回退，'
      }传输功能保持可用。建议通过可信 HTTPS 反向代理访问。`
    : !cryptoCapabilities.hasWebCrypto
      ? '当前浏览器未提供 Web Crypto (crypto.subtle)：文件校验将使用本地打包的 SHA-256 实现，传输功能保持可用。'
      : '';

  const pairingNotice = modeAccountDiscoveryEnabled
    ? `同帳號模式：已驗證 ${
        modeIdentity.account ?? ''
      }；僅列出同帳號在線裝置（不含本機），點選裝置即建立配對（不自動連線）。仍可使用一次性配對碼或 QR（有效期 ${Math.max(
        1,
        Math.round(modePairingConfig.codeTtlMs / 1000)
      )} 秒，最多 ${modePairingConfig.maxAttempts} 次嘗試）。已建立連線不會因時間過期；雙方都斷開後保留 ${graceSeconds} 秒重連寬限（resume token）。`
    : modeIdentity.mode === 'header'
      ? `身份未驗證（未通過受信代理）：不列出同帳號裝置，僅可使用一次性配對碼或 QR。配對碼有效期 ${Math.max(
          1,
          Math.round(modePairingConfig.codeTtlMs / 1000)
        )} 秒，最多 ${modePairingConfig.maxAttempts} 次嘗試。`
      : modeDiscoveryEnabled
        ? '可信 LAN 发现已由服务端显式启用（TRUSTED_LAN_DISCOVERY）：仅用于可信局域网；所有会话仍由服务端授权。'
        : `公网模式（默认）：不注册广播、不列出设备，不能凭 ID 交互；仅通过服务端一次性配对码或 QR 连接。配对码有效期 ${Math.max(
            1,
            Math.round(modePairingConfig.codeTtlMs / 1000)
          )} 秒，最多 ${modePairingConfig.maxAttempts} 次尝试。已建立连接不会因时间过期；双方都断开后保留 ${graceSeconds} 秒重连宽限（resume token），期间可自动重连。`;

  const pairingPanel = (
    <PairingPanel
      shortCode={currentShortCode}
      expiresAt={currentShortCodeExpiry}
      codeTtlMs={modePairingConfig.codeTtlMs}
      maxAttempts={modePairingConfig.maxAttempts}
      mode={mode}
      onGenerate={handleGenerateCode}
      onRevoke={handleRevokeCode}
      onEnterCode={() => setShowShortCodeModal(true)}
    />
  );

  return (
    <div
      className="app"
      data-mode={mode}
      data-secure-context={cryptoCapabilities.isSecureContext ? 'true' : 'false'}
      data-sha256-provider={cryptoCapabilities.sha256Provider}
      data-public-mode={String(modePublicMode)}
      data-discovery-enabled={String(modeDiscoveryEnabled)}
      data-identity-mode={modeIdentity.mode}
      data-identity-authenticated={String(modeIdentity.authenticated)}
      data-account-discovery-enabled={String(modeAccountDiscoveryEnabled)}
      data-pairing-ttl-ms={String(modePairingConfig.codeTtlMs)}
      data-pairing-max-attempts={String(modePairingConfig.maxAttempts)}
      data-disconnect-grace-ms={String(modeDisconnectGraceMs)}
      data-session-state={sessionState}
    >
      <header className="app-header">
        <h1>FastShare</h1>
        <div className="mode-switch">
          <button
            className={mode === 'relay' ? 'active' : ''}
            onClick={() => handleModeSwitch('relay')}
          >
            Relay
          </button>
          <button
            className={mode === 'p2p' ? 'active' : ''}
            onClick={() => handleModeSwitch('p2p')}
          >
            P2P
          </button>
        </div>
        <ConnectionStatus
          connected={currentConnected}
          connecting={currentConnecting}
          statusText={connectionStatusText}
          clientId={
            mode === 'relay' ? (relayPeer?.deviceId ?? null) : (remoteDevice?.deviceId ?? null)
          }
          clientName={
            mode === 'relay'
              ? (relayPeer?.displayName ?? null)
              : (remoteDevice?.displayName ?? null)
          }
        />
      </header>

      {currentError && <div className="error-message">{currentError}</div>}

      {showContextNotice && (
        <div className="context-notice" role="status">
          {contextNotice}
        </div>
      )}

      <div
        className={`mode-notice ${
          modeAccountDiscoveryEnabled
            ? 'mode-notice--account'
            : modeDiscoveryEnabled
              ? 'mode-notice--lan'
              : 'mode-notice--public'
        }`}
        role="status"
        data-public-mode={String(modePublicMode)}
        data-discovery-enabled={String(modeDiscoveryEnabled)}
        data-account-discovery-enabled={String(modeAccountDiscoveryEnabled)}
      >
        {pairingNotice}
      </div>

      <main className="app-main">
        <section className="device-section">
          {mode === 'relay' ? (
            <div className="relay-device-section">
              <DeviceList
                clients={relayClients}
                selectedClientId={relayPeer?.deviceId ?? null}
                onSelectClient={(id) => {
                  void pairRelayWithDiscovered(id);
                }}
                onRefresh={refreshClients}
                accountMode={relayAccountDiscoveryEnabled}
                loading={relayDevicesLoading}
              />
              {relayConnected && relayPeer ? (
                <div className="connected-device">
                  <p>
                    Connected to: <strong>{relayPeer.displayName}</strong>
                  </p>
                  <button onClick={relayUnpair} className="disconnect-btn">
                    Disconnect
                  </button>
                </div>
              ) : relayPeer ? (
                <div
                  className="session-waiting"
                  data-session-state={sessionState}
                  data-grace-ms={modeDisconnectGraceMs}
                >
                  <p className="session-waiting__title">
                    {sessionState === 'reconnecting'
                      ? 'Connection lost — reconnecting…'
                      : 'Peer disconnected — waiting for them to reconnect.'}
                  </p>
                  <p className="session-waiting__grace">{graceNote}</p>
                  <button onClick={relayUnpair} className="disconnect-btn">
                    Disconnect
                  </button>
                </div>
              ) : (
                pairingPanel
              )}
            </div>
          ) : (
            <div className="p2p-device-section">
              <div className="p2p-header">
                <h3>
                  {p2pAccountDiscoveryEnabled ? 'Same-account devices' : 'Online Devices'} (
                  {p2pDiscoveryEnabled || p2pAccountDiscoveryEnabled
                    ? discoveredDevices.length
                    : 0}
                  )
                </h3>
                <button onClick={refreshDevices} className="refresh-btn">
                  Refresh
                </button>
              </div>

              {p2pConnected ? (
                <div className="connected-device">
                  <p>
                    Connected to: <strong>{remoteDevice?.displayName}</strong>
                  </p>
                  <button onClick={p2pDisconnect} className="disconnect-btn">
                    Disconnect
                  </button>
                </div>
              ) : p2pHasSession ? (
                <div
                  className="session-waiting"
                  data-session-state={sessionState}
                  data-grace-ms={modeDisconnectGraceMs}
                >
                  <p className="session-waiting__title">
                    {sessionState === 'reconnecting'
                      ? 'Connection lost — reconnecting…'
                      : sessionState === 'connecting'
                        ? 'Establishing encrypted P2P channel…'
                        : 'Peer disconnected — waiting for them to reconnect.'}
                  </p>
                  <p className="session-waiting__grace">{graceNote}</p>
                  <button onClick={p2pDisconnect} className="disconnect-btn">
                    Disconnect
                  </button>
                </div>
              ) : (
                <>
                  <div className="p2p-devices">
                    {!p2pDiscoveryEnabled && !p2pAccountDiscoveryEnabled ? (
                      <p className="no-devices public-discovery-note">
                        Public mode: device discovery and broadcasts are disabled. Pair with a
                        one-time code.
                      </p>
                    ) : p2pDevicesLoading && discoveredDevices.length === 0 ? (
                      <p className="no-devices loading-devices">Loading devices...</p>
                    ) : discoveredDevices.length === 0 ? (
                      <p className="no-devices">
                        {p2pAccountDiscoveryEnabled
                          ? 'No other same-account devices online'
                          : 'No other devices found'}
                      </p>
                    ) : (
                      <ul className="device-items">
                        {discoveredDevices.map((device) => (
                          <li
                            key={device.deviceId}
                            data-device-id={device.deviceId}
                            className="device-item"
                            onClick={() => connectP2PDevice(device.deviceId)}
                          >
                            <span className="device-name">{device.displayName}</span>
                            <span className="device-status">{device.status}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  {remoteDevice && p2pConnecting && (
                    <p className="connecting-note">Establishing encrypted P2P channel…</p>
                  )}
                  {pairingPanel}
                </>
              )}
            </div>
          )}
        </section>

        <section className="transfer-section">
          <h3>Send File</h3>
          <FileSelector
            onFileSelect={handleFileSelect}
            disabled={!currentConnected}
          />
          {selectedFile && <p className="selected-file">Selected: {selectedFile.name}</p>}
        </section>

        <section className="progress-section">
          <TransferProgress transfers={transfers} />
        </section>

        <section className="shared-text-section">
          <SharedTextBox isConnected={currentConnected} />
        </section>
      </main>

      {showShortCodeModal && (
        <div className="modal-overlay" onClick={() => setShowShortCodeModal(false)}>
          <div className="modal-content" onClick={(e) => e.stopPropagation()}>
            <h3>Enter Short Code</h3>
            <input
              type="text"
              value={shortCodeInput}
              onChange={(e) => setShortCodeInput(e.target.value.toUpperCase())}
              placeholder="XXXXXX-YY"
              className="short-code-input"
            />
            <div className="modal-actions">
              <button onClick={handleConnectWithCode} className="connect-btn">
                Connect
              </button>
              <button onClick={() => setShowShortCodeModal(false)} className="cancel-btn">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

interface PendingPair {
  code: string;
  mode?: TransferMode;
}

function readPairFromHash(): PendingPair | null {
  const hash = window.location.hash;
  if (!hash.startsWith('#pair=')) {
    return null;
  }
  const params = new URLSearchParams(hash.slice(1));
  const raw = params.get('pair');
  if (!raw) {
    return null;
  }
  let code = raw;
  try {
    code = decodeURIComponent(raw);
  } catch {
    // Keep raw value; server validation rejects malformed codes.
  }
  code = code.trim().toUpperCase();
  if (!code) {
    return null;
  }
  const rawMode = (params.get('mode') || '').trim().toLowerCase();
  const pairMode: TransferMode | undefined =
    rawMode === 'p2p' ? 'p2p' : rawMode === 'relay' ? 'relay' : undefined;
  return { code, mode: pairMode };
}

function clearPairFragment(): void {
  if (window.location.hash.startsWith('#pair=')) {
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
  }
}
