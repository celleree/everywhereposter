'use client';

import React, {
  createContext,
  ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import {
  readSubmissionStatus,
  type SubmissionDestination,
  type SubmissionStatus,
} from '@gitroom/helpers/utils/submission.status';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import type { Integrations } from '@gitroom/frontend/components/launches/calendar.context';
import { useLaunchStore } from './store';
import { useGuidedComposerStore } from './guided.composer.store';
import { hydrateComposerDraft } from './composer.draft.hydration';
import {
  type ComposerDraft,
  type Journal,
  MAX_BYTES,
  composerDraftKey,
  immediateReceiptKey,
  readComposerDraft,
  readImmediateReceipt,
  snapshotComposerDraft,
} from './composer.draft.storage';

export {
  type ComposerDraft,
  composerDraftKey,
  hydrateComposerDraft,
  immediateReceiptKey,
  readComposerDraft,
  readImmediateReceipt,
  readSubmissionStatus,
  snapshotComposerDraft,
};
export { draftJson } from './composer.draft.storage';
export { INTERRUPTED_GENERATION } from './composer.draft.hydration';

const resetComposerState = () => {
  useLaunchStore.getState().reset();
  useLaunchStore.setState({ repeater: undefined });
  useGuidedComposerStore.getState().resetGuidedComposer();
};

const submissionLabels: Record<SubmissionDestination['state'], string> = {
  unavailable: 'Unavailable', uncertain: 'Outcome unconfirmed', published: 'Published',
  'reconnect-required': 'Reconnect account', 'failed-before-provider': 'Stopped before publishing',
  failed: 'Needs review', processing: 'Processing',
};

type Recovery = {
  active: boolean;
  restored: boolean;
  restoredSourceId: string | null;
  publishLocked: boolean;
  timing: ComposerDraft['timing'];
  setTiming: (timing: ComposerDraft['timing']) => void;
  prepareSubmission: (destinationIds: string[]) => boolean;
  beginSubmission: (destinationIds: string[]) => boolean;
  beginImmediateSubmission: (destinationIds: string[]) => Promise<string | null>;
  checkImmediateSubmission: () => Promise<void>;
  isImmediateSubmissionCurrent: (id: string) => boolean;
  safeSubmissionFailure: () => void;
  settingsSaveFailed: () => void;
  savedDraftComplete: () => void;
};
const RecoveryContext = createContext<Recovery>({
  active: false,
  restored: false,
  restoredSourceId: null,
  publishLocked: false,
  timing: 'now',
  setTiming: () => {},
  prepareSubmission: () => true,
  beginSubmission: () => true,
  beginImmediateSubmission: async () => null,
  checkImmediateSubmission: async () => {},
  isImmediateSubmissionCurrent: () => false,
  safeSubmissionFailure: () => {},
  settingsSaveFailed: () => {},
  savedDraftComplete: () => {},
});
export const useComposerDraftRecovery = () => useContext(RecoveryContext);

export function ComposerDraftRecovery({
  integrations,
  children,
}: {
  integrations: Integrations[];
  children: ReactNode;
}) {
  const user = useUser();
  const fetcher = useFetch();
  const scope =
    user?.id && user?.orgId ? composerDraftKey(user.id, user.orgId) : '';
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const latest = useRef({ integrations, fetcher, user });
  latest.current = { integrations, fetcher, user };
  const [phase, setPhase] = useState<'loading' | 'ready' | 'blocked'>(
    'loading'
  );
  const [ownPostStarted, setOwnPostStarted] = useState(false);
  const ownPostStartedRef = useRef(false);
  const [foreignLock, setForeignLock] = useState(false);
  const foreignLockRef = useRef(false);
  const [message, setMessage] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [restored, setRestored] = useState<ComposerDraft | null>(null);
  const [timing, setTiming] = useState<ComposerDraft['timing']>('now');
  const timingRef = useRef(timing);
  timingRef.current = timing;
  const journalRef = useRef<Journal | null>(null);
  const readyRef = useRef(false);
  const readyScopeRef = useRef('');
  const completedRef = useRef(false);
  const saveRef = useRef<() => boolean>(() => false);
  const [submissionStatus, setSubmissionStatus] = useState<SubmissionStatus | null>(null);
  const [checkingSubmission, setCheckingSubmission] = useState(false);
  const statusRequest = useRef(0);
  const recoveryMutation = useRef(false);

  const checkImmediateSubmission = async (action?: 'resume' | string) => {
    const journal = journalRef.current;
    if (!scope || currentScope.current !== scope || !journal?.durableImmediate || recoveryMutation.current ||
        (action && readyScopeRef.current !== scope)) return;
    // Only a current server classification can expose a recovery mutation.
    if (action && (!submissionStatus || submissionStatus.submissionId !== journal.attemptId ||
        !submissionStatus.destinations.some(item => action === 'resume'
          ? item.recoverability === 'resume-dispatch'
          : item.integrationId === action && item.recoverability === 'retry-before-provider'))) return;
    if (action) recoveryMutation.current = true;
    const request = ++statusRequest.current;
    const stillCurrent = () => currentScope.current === scope && request === statusRequest.current && journalRef.current?.attemptId === journal.attemptId;
    setCheckingSubmission(true);
    setSubmissionStatus(null);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const suffix = !action ? '' : action === 'resume' ? '/resume' : `/destinations/${encodeURIComponent(action)}/retry`;
      const response = await latest.current.fetcher(`/posts/submissions/${encodeURIComponent(journal.attemptId)}${suffix}`, { method: action ? 'POST' : 'GET', signal: controller.signal });
      if (!response.ok) throw new Error('Publishing status is unavailable. The original request may have been accepted; do not resend it.');
      const status = readSubmissionStatus(await response.json(), journal);
      if (stillCurrent()) { setSubmissionStatus(status); if (phase === 'ready') setMessage(''); }
    } catch {
      if (stillCurrent()) setMessage('Publishing status could not be confirmed. Your attempt remains locked; check status again before taking further action.');
    } finally {
      clearTimeout(timeout);
      if (stillCurrent()) setCheckingSubmission(false);
      if (action) recoveryMutation.current = false;
    }
  };

  useEffect(() => {
    let active = true;
    readyRef.current = false;
    readyScopeRef.current = '';
    setPhase('loading');
    setAcknowledged(false);
    setRestored(null);
    setSubmissionStatus(null);
    setCheckingSubmission(false);
    statusRequest.current++;
    completedRef.current = false;
    journalRef.current = null;
    ownPostStartedRef.current = false;
    setOwnPostStarted(false);
    foreignLockRef.current = false;
    setForeignLock(false);
    (async () => {
      try {
        if (!scope) {
          if (active) setPhase('ready');
          return;
        }
        const raw = localStorage.getItem(scope);
        const receipt = readImmediateReceipt(localStorage.getItem(immediateReceiptKey(scope)));
        journalRef.current = receipt;
        if (receipt) { ownPostStartedRef.current = true; setOwnPostStarted(true); }
        if (raw) {
          const {
            user: identity,
            integrations: channels,
            fetcher: get,
          } = latest.current;
          const draft = readComposerDraft(raw, identity!.id, identity!.orgId);
          if (receipt) draft.journal = receipt;
          // Receipt lookup does not depend on the source media still hydrating.
          journalRef.current = draft.journal;
          setRestored(draft);
          await hydrateComposerDraft(draft, channels, get, () => active);
          if (!active) return;
          journalRef.current = draft.journal;
          setTiming(draft.timing);
          setRestored(draft);
        } else if (active) {
          resetComposerState();
          setTiming('now');
        }
        if (active) {
          setMessage('');
          setPhase('ready');
        }
      } catch (error) {
        if (active) {
          setMessage(
            error instanceof Error
              ? error.message
              : 'Draft recovery failed. Your saved work has been kept.'
          );
          setPhase('blocked');
        }
      }
    })();
    return () => {
      active = false;
      readyRef.current = false;
    };
  }, [scope, attempt]);

  const adoptJournal = () => {
    if (!scope) return false;
    const raw = localStorage.getItem(scope);
    const identity = latest.current.user!;
    // The dedicated receipt is authoritative and ordinary draft autosave never
    // writes it. A stale tab can overwrite a draft, but cannot erase this fence.
    const stored = readImmediateReceipt(localStorage.getItem(immediateReceiptKey(scope))) || (raw
      ? readComposerDraft(raw, identity.id, identity.orgId).journal
      : null);
    if (stored && (stored.attemptId !== journalRef.current?.attemptId ||
        (stored.durableImmediate && !journalRef.current?.durableImmediate))) {
      statusRequest.current++;
      setSubmissionStatus(null);
      setCheckingSubmission(false);
      journalRef.current = stored;
      foreignLockRef.current = true;
      setForeignLock(true);
    }
    return foreignLockRef.current;
  };
  useEffect(() => {
    if (phase !== 'ready' || !scope) return;
    readyRef.current = true;
    readyScopeRef.current = scope;
    const identity = latest.current.user!;
    const save = () => {
      if (!readyRef.current || !useLaunchStore.getState().global.length)
        return completedRef.current;
      try {
        adoptJournal();
        const raw = JSON.stringify(
          snapshotComposerDraft(
            identity.id,
            identity.orgId,
            timingRef.current,
            journalRef.current
          )
        );
        if (raw.length > MAX_BYTES)
          throw new Error('The composer draft is too large to recover.');
        localStorage.setItem(scope, raw);
        return true;
      } catch {
        setMessage(
          'Your draft cannot be saved in this browser. Keep this page open or save a draft before leaving.'
        );
        return false;
      }
    };
    saveRef.current = save;
    const stopLaunch = useLaunchStore.subscribe(save);
    const stopGuided = useGuidedComposerStore.subscribe(save);
    const leaving = (event: BeforeUnloadEvent) => {
      if (useLaunchStore.getState().locked || !save()) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    const navigate = (event: MouseEvent) => {
      if (
        !(event.target instanceof Element) ||
        !event.target.closest('a[href]')
      )
        return;
      if (
        (useLaunchStore.getState().locked || !save()) &&
        !window.confirm(
          'Some composer work cannot be recovered in this browser, including any upload still in progress. Leave this page?'
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const storageChanged = (event: StorageEvent) => {
      if (event.key === scope || event.key === immediateReceiptKey(scope)) {
        try {
          adoptJournal();
        } catch {
          setMessage(
            'Draft storage changed unexpectedly. Check Schedule before publishing.'
          );
        }
      }
    };
    window.addEventListener('storage', storageChanged);
    document.addEventListener('click', navigate, true);
    window.addEventListener('beforeunload', leaving);
    window.addEventListener('pagehide', save);
    save();
    return () => {
      save();
      readyRef.current = false;
      readyScopeRef.current = '';
      stopLaunch();
      stopGuided();
      window.removeEventListener('storage', storageChanged);
      document.removeEventListener('click', navigate, true);
      window.removeEventListener('beforeunload', leaving);
      window.removeEventListener('pagehide', save);
      resetComposerState();
    };
  }, [phase, scope]);

  useEffect(() => {
    if ((phase === 'ready' || phase === 'blocked') && journalRef.current?.durableImmediate) void checkImmediateSubmission();
    return () => { statusRequest.current++; };
  }, [phase, scope, restored]);

  const prepareSubmission = (destinationIds: string[]) => {
    if (restored?.journal || !scope) return !restored?.journal;
    if (ownPostStartedRef.current) return false;
    try {
      if (adoptJournal()) return false;
    } catch {
      return false;
    }
    journalRef.current ||= {
      destinationIds,
      startedAt: Date.now(),
      attemptId: Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, '0')
      ).join(''),
    };
    return saveRef.current() && !foreignLockRef.current;
  };
  const beginSubmission = (destinationIds: string[]) => {
    // Preparation may pass through validation; only the actual POST consumes it.
    // This ref also blocks a retry before React renders the visible lock.
    if (!prepareSubmission(destinationIds)) return false;
    ownPostStartedRef.current = true;
    setOwnPostStarted(true);
    return true;
  };
  const beginImmediateSubmission = async (destinationIds: string[]) => {
    if (!scope || currentScope.current !== scope || restored?.journal || ownPostStartedRef.current ||
        !readyRef.current || readyScopeRef.current !== scope || !navigator.locks?.request || !destinationIds.length ||
        new Set(destinationIds).size !== destinationIds.length) {
      setMessage('Publishing needs working browser storage and tab coordination. Keep this draft open and try again in a supported secure browser.');
      return null;
    }
    try {
      return await navigator.locks.request(`publishing:${scope}`, { ifAvailable: true }, async lock => {
        if (!lock || currentScope.current !== scope || readyScopeRef.current !== scope || ownPostStartedRef.current || !readyRef.current) return null;
        if (localStorage.getItem(immediateReceiptKey(scope)) !== null) { adoptJournal(); return null; }
        if (!prepareSubmission(destinationIds)) return null;
        const journal = journalRef.current!;
        if (journal.destinationIds.length !== destinationIds.length || !destinationIds.every(id => journal.destinationIds.includes(id))) return null;
        journalRef.current = { ...journal, durableImmediate: true };
        timingRef.current = 'now';
        setTiming('now');
        if (!saveRef.current() || foreignLockRef.current) return null;
        // Written once under the admission lock; cleared only after every
        // destination is confirmed published, under that same lock.
        localStorage.setItem(immediateReceiptKey(scope), JSON.stringify(journalRef.current));
        ownPostStartedRef.current = true;
        setOwnPostStarted(true);
        return journal.attemptId;
      });
    } catch {
      setMessage('The publishing attempt could not be saved safely. No new request was started.');
      return null;
    }
  };
  const safeSubmissionFailure = () => {
    if (ownPostStartedRef.current) return;
    try {
      if (adoptJournal() || !scope) return;
      const identity = latest.current.user!;
      const raw = localStorage.getItem(scope);
      if (raw) {
        const saved = readComposerDraft(raw, identity.id, identity.orgId);
        localStorage.setItem(
          scope,
          JSON.stringify({ ...saved, journal: null })
        );
      }
      journalRef.current = null;
      saveRef.current();
    } catch {
      setMessage(
        'The publishing attempt remains locked. Check Schedule before trying again.'
      );
    }
  };
  const savedDraftComplete = () => {
    try {
      if (!scope || adoptJournal() || journalRef.current) return;
      localStorage.removeItem(scope);
      completedRef.current = true;
      readyRef.current = false;
    } catch {
      setMessage(
        'Your post draft was saved, but temporary composer recovery could not be cleared.'
      );
    }
  };
  const startBlank = () => {
    if (currentScope.current !== scope) return;
    const discard = () => {
    try { if (scope) adoptJournal(); } catch { return; }
    // Clearing an uncertain receipt must never mint another publishing identity.
    if (journalRef.current?.durableImmediate && (!submissionStatus || checkingSubmission ||
        submissionStatus.submissionId !== journalRef.current.attemptId ||
        !submissionStatus.destinations.every(item => item.recoverability === 'complete'))) {
      setMessage('Resolve the existing publishing attempt before starting a new draft.');
      return;
    }
    if (
      !window.confirm(
        'Discard the saved composer work? Check Schedule and connected accounts for any previous publishing request before starting again.'
      )
    )
      return;
    try {
      if (scope) {
        localStorage.removeItem(scope);
        localStorage.removeItem(immediateReceiptKey(scope));
      }
    } catch {
      setMessage('The saved draft could not be discarded.');
      return;
    }
    readyRef.current = false;
    setPhase('loading');
    resetComposerState();
    setAttempt((value) => value + 1);
    };
    try { if (scope) adoptJournal(); } catch { return; }
    if (navigator.locks?.request) {
      void navigator.locks.request(`publishing:${scope}`, { ifAvailable: true }, lock => {
        if (lock && currentScope.current === scope) discard();
      }).catch(() => setMessage('The saved publishing attempt could not be cleared safely.'));
    } else if (!journalRef.current?.durableImmediate) discard();
  };
  const submissionRecovery = journalRef.current?.durableImmediate && <div aria-label="Submission status">
    {submissionStatus?.destinations.map(item => <div key={item.integrationId}>
      <p>{integrations.find(account => account.id === item.integrationId)?.name || 'Selected account'}: {submissionLabels[item.state]}</p>
      {phase === 'ready' && item.recoverability === 'retry-before-provider' && <button type="button" disabled={checkingSubmission}
        onClick={() => void checkImmediateSubmission(item.integrationId)}>Retry publishing to {integrations.find(account => account.id === item.integrationId)?.name || 'selected account'}</button>}
    </div>)}
    <button type="button" disabled={checkingSubmission} onClick={() => void checkImmediateSubmission()}>Check publishing status</button>
    {phase === 'ready' && submissionStatus?.destinations.some(item => item.recoverability === 'resume-dispatch') && <button type="button"
      disabled={checkingSubmission} onClick={() => void checkImmediateSubmission('resume')}>Resume pending dispatch</button>}
  </div>;
  if (phase === 'loading')
    return <div role="status">Restoring your composer…</div>;
  if (phase === 'blocked')
    return (
      <div role="alert">
        {message}
        <p>Your saved text and settings have been retained.</p>
        {submissionRecovery}
        <button type="button" onClick={() => setAttempt((value) => value + 1)}>
          Retry recovery
        </button>
        <button type="button" onClick={startBlank}>
          Discard saved draft
        </button>
      </div>
    );
  return (
    <RecoveryContext.Provider
      value={{
        active: !!scope,
        restored: !!restored,
        restoredSourceId: restored?.guided.sourceMediaId || null,
        publishLocked: !!restored?.journal || foreignLock || ownPostStarted,
        timing,
        setTiming: (value) => {
          timingRef.current = value;
          setTiming(value);
          saveRef.current();
        },
        prepareSubmission,
        beginSubmission,
        beginImmediateSubmission,
        checkImmediateSubmission,
        isImmediateSubmissionCurrent: id => currentScope.current === scope && readyScopeRef.current === scope && readyRef.current &&
          journalRef.current?.attemptId === id && ownPostStartedRef.current,
        safeSubmissionFailure,
        savedDraftComplete,
        settingsSaveFailed: () =>
          setMessage(
            'Some platform settings cannot be saved for recovery. Save a draft or keep this page open before leaving.'
          ),
      }}
    >
      {!!message && <div role="alert">{message}</div>}
      {(!!restored?.journal || foreignLock || ownPostStarted) && (
        <section aria-label="Publishing recovery" className="mb-[16px] rounded-[12px] border border-newBorder bg-newBgColorInner p-[16px]">
          {acknowledged ? <p role="status">Publishing remains locked until you start a new draft.</p> : <div role="alert">
            <h2 className="font-[600]">Check your previous publishing request</h2>
            <p>A previous publishing request may already have been accepted. Check Schedule and connected accounts before starting another post.</p>
          </div>}
          <div className="mt-[8px] flex flex-wrap gap-[12px]">
            <a href="/launches" className="inline-flex min-h-[44px] items-center underline">Open Schedule</a>
            <button type="button" className="min-h-[44px] underline" onClick={() => setAcknowledged(value => !value)}>{acknowledged ? 'Show recovery details' : 'Acknowledge notice'}</button>
            <button type="button" className="min-h-[44px] underline" onClick={startBlank}>Start a new draft</button>
          </div>
          {submissionRecovery}
        </section>
      )}
      <React.Fragment key={attempt}>{children}</React.Fragment>
    </RecoveryContext.Provider>
  );
}
