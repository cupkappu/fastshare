import { useEffect, useState } from 'react';
import { QrCode } from './QrCode';

interface PairingPanelProps {
  shortCode: string | null;
  expiresAt: number | null;
  codeTtlMs: number;
  maxAttempts: number;
  mode: 'relay' | 'p2p';
  onGenerate: () => void | Promise<void>;
  onRevoke: () => void;
  onEnterCode: () => void;
}

export function PairingPanel({
  shortCode,
  expiresAt,
  codeTtlMs,
  maxAttempts,
  mode,
  onGenerate,
  onRevoke,
  onEnterCode,
}: PairingPanelProps) {
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!expiresAt) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  useEffect(() => {
    if (!copied) {
      return;
    }
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const remainingSeconds = expiresAt ? Math.max(0, Math.ceil((expiresAt - now) / 1000)) : null;
  const expired = remainingSeconds !== null && remainingSeconds <= 0;
  const ttlSeconds = Math.max(1, Math.round(codeTtlMs / 1000));
  const pairingUrl = shortCode
    ? `${window.location.origin}/#pair=${encodeURIComponent(shortCode)}&mode=${mode}`
    : null;

  const handleCopy = async () => {
    if (!shortCode) {
      return;
    }
    try {
      await navigator.clipboard.writeText(shortCode);
      setCopied(true);
    } catch {
      try {
        const textarea = document.createElement('textarea');
        textarea.value = shortCode;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
        setCopied(true);
      } catch {
        // Clipboard unavailable; the code remains visible for manual entry.
      }
    }
  };

  return (
    <div
      className="short-code-section"
      data-ttl-ms={codeTtlMs}
      data-max-attempts={maxAttempts}
      data-pairing-mode={mode}
    >
      <h4>Connect with One-Time Code</h4>
      <p className="pairing-hint">
        Single-use code · TTL {ttlSeconds}s · max {maxAttempts} attempts · never logged
      </p>
      <div className="short-code-actions">
        {shortCode ? (
          <div className="short-code-display">
            {pairingUrl && (
              <div className="pairing-qr">
                <QrCode value={pairingUrl} />
                <p className="qr-hint">
                  Scan with the other device&apos;s camera to open the pairing link.
                </p>
              </div>
            )}
            <p>
              Your code: <strong>{shortCode}</strong>
            </p>
            <p className="expires">
              {remainingSeconds !== null && remainingSeconds > 0
                ? `Expires in: ${remainingSeconds}s`
                : 'Expired — generate a new code'}
            </p>
            <div className="short-code-buttons">
              <button type="button" onClick={handleCopy} className="copy-code-btn">
                {copied ? 'Copied' : 'Copy Code'}
              </button>
              {expired && (
                <button type="button" onClick={onGenerate} className="generate-btn">
                  Generate New Code
                </button>
              )}
              <button type="button" onClick={onRevoke} className="revoke-btn">
                Revoke
              </button>
            </div>
          </div>
        ) : (
          <button type="button" onClick={onGenerate} className="generate-btn">
            Generate Short Code
          </button>
        )}
        <button type="button" onClick={onEnterCode} className="enter-code-btn">
          Enter Code
        </button>
      </div>
    </div>
  );
}
