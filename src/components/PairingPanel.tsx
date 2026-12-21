import { useEffect, useState } from 'react';

interface PairingPanelProps {
  shortCode: string | null;
  expiresAt: number | null;
  codeTtlMs: number;
  maxAttempts: number;
  onGenerate: () => void | Promise<void>;
  onRevoke: () => void;
  onEnterCode: () => void;
}

export function PairingPanel({
  shortCode,
  expiresAt,
  codeTtlMs,
  maxAttempts,
  onGenerate,
  onRevoke,
  onEnterCode,
}: PairingPanelProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!expiresAt) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [expiresAt]);

  const remainingSeconds = expiresAt ? Math.max(0, Math.ceil((expiresAt - now) / 1000)) : null;
  const ttlSeconds = Math.max(1, Math.round(codeTtlMs / 1000));

  return (
    <div
      className="short-code-section"
      data-ttl-ms={codeTtlMs}
      data-max-attempts={maxAttempts}
    >
      <h4>Connect with One-Time Code</h4>
      <p className="pairing-hint">
        Single-use code · TTL {ttlSeconds}s · max {maxAttempts} attempts · never logged
      </p>
      <div className="short-code-actions">
        {shortCode ? (
          <div className="short-code-display">
            <p>
              Your code: <strong>{shortCode}</strong>
            </p>
            <p className="expires">
              {remainingSeconds !== null && remainingSeconds > 0
                ? `Expires in: ${remainingSeconds}s`
                : 'Expired — generate a new code'}
            </p>
            <button type="button" onClick={onRevoke} className="revoke-btn">
              Revoke
            </button>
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
