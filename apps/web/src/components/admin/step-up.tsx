'use client';

import { FormEvent, ReactNode, useCallback, useRef, useState } from 'react';
import { Button, Input, Label } from '@/components/ui';

/**
 * Step-up proof for credential-sensitive account changes. The API requires
 * one of these fields in the request body (StepUpBodyDto in
 * apps/api/src/auth/auth.controller.ts) for: profile password change,
 * TOTP setup/disable, passkey register-options/delete, API-key creation and
 * application-password creation. There is no server-side step-up session,
 * so the prompt runs before each such action. A missing/wrong proof comes
 * back as 401 with a message ("Confirm your current password (or an
 * authenticator code) to make this change" / "Current password did not
 * match") — see isStepUpError.
 */
export interface StepUpProof {
  currentPassword?: string;
  code?: string;
}

export function isStepUpError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const status = (err as Error & { status?: number }).status;
  return (
    status === 401 &&
    /confirm your current password|current password did not match/i.test(err.message)
  );
}

interface PendingPrompt {
  action: string;
  resolve: (proof: StepUpProof | null) => void;
}

/**
 * Promise-based prompt: `const proof = await requestStepUp('create an API
 * key')`; null means the user cancelled. Render `stepUpDialog` once in the
 * screen. Fields are cleared on close and never stored.
 */
export function useStepUp(): {
  requestStepUp: (action: string) => Promise<StepUpProof | null>;
  stepUpDialog: ReactNode;
} {
  const [pending, setPending] = useState<PendingPrompt | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const pendingRef = useRef<PendingPrompt | null>(null);

  const close = useCallback((proof: StepUpProof | null) => {
    pendingRef.current?.resolve(proof);
    pendingRef.current = null;
    setPending(null);
    setPassword('');
    setCode('');
    setError('');
  }, []);

  const requestStepUp = useCallback(
    (action: string) =>
      new Promise<StepUpProof | null>((resolve) => {
        // A second request supersedes an open prompt (treated as cancelled).
        pendingRef.current?.resolve(null);
        const next = { action, resolve };
        pendingRef.current = next;
        setPassword('');
        setCode('');
        setError('');
        setPending(next);
      }),
    [],
  );

  function submit(event: FormEvent) {
    event.preventDefault();
    const proof: StepUpProof = {};
    if (password) proof.currentPassword = password;
    if (code.trim()) proof.code = code.trim();
    if (!proof.currentPassword && !proof.code) {
      setError('Enter your current password or an authenticator code.');
      return;
    }
    close(proof);
  }

  const stepUpDialog = pending ? (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Confirm it is you"
      onKeyDown={(event) => {
        if (event.key === 'Escape') close(null);
      }}
    >
      <form className="w-full max-w-sm border border-[#c3c4c7] bg-white p-4" onSubmit={submit}>
        <h2 className="mb-2 text-base">Confirm it is you</h2>
        <p className="op-description mb-3">
          To {pending.action}, enter your current password, or an authenticator code if
          two-factor authentication is enabled.
        </p>
        {error ? (
          <p className="mb-3 text-[13px] text-[#d63638]" role="alert">
            {error}
          </p>
        ) : null}
        <Label htmlFor="step-up-password">Current password</Label>
        <Input
          id="step-up-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(event) => setPassword(event.target.value)}
          autoFocus
        />
        <Label htmlFor="step-up-code" className="mt-3">
          Authenticator code
        </Label>
        <Input
          id="step-up-code"
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="123456"
          value={code}
          onChange={(event) => setCode(event.target.value)}
        />
        <div className="mt-4 flex gap-2">
          <Button type="submit">Confirm</Button>
          <Button type="button" variant="secondary" onClick={() => close(null)}>
            Cancel
          </Button>
        </div>
      </form>
    </div>
  ) : null;

  return { requestStepUp, stepUpDialog };
}
