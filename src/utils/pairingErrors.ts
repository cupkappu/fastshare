const PAIRING_ERROR_MESSAGES: Record<string, string> = {
  SHORT_CODE_EXPIRED:
    'Pairing code expired. Generate a new code or QR on the other device and try again.',
  SHORT_CODE_USED:
    'Pairing code has already been used. Generate a new code or QR on the other device.',
  SHORT_CODE_INVALID:
    'Pairing code is invalid or was revoked. Check the code or generate a new one.',
  MAX_ATTEMPTS_REACHED:
    'Too many pairing attempts. Wait and try again, or generate a new code or QR on the other device.',
  CANNOT_PAIR_SELF: 'Cannot pair with your own code. Use the code on the other device.',
  RESUME_EXPIRED: 'Reconnect grace expired. Pair again with a new code or QR.',
  RESUME_TOKEN_INVALID:
    'Reconnect grace expired or session ended. Pair again with a new code or QR.',
  RESUME_ALREADY_ATTACHED: 'Session is already active on another connection.',
  IDENTITY_REQUIRED:
    'Same-account connection requires trusted proxy identity. Use a one-time code or QR instead.',
  ACCOUNT_LIMIT_REACHED: 'Too many devices or sessions for this account. Disconnect another device first.',
  RATE_LIMITED: 'Too many device-list requests. Wait a moment and try again.',
};

export function formatPairingError(error: unknown, fallback = 'Pairing failed'): string {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = String((error as { code?: unknown }).code || '');
    if (PAIRING_ERROR_MESSAGES[code]) {
      return PAIRING_ERROR_MESSAGES[code];
    }
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const message = String((error as { message?: unknown }).message || '');
    if (message) {
      return message;
    }
  }
  return fallback;
}
