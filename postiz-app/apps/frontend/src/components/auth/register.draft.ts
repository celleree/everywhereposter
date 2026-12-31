export const REGISTER_DRAFT_KEY = 'ep-register-draft';

export type RegisterDraft = {
  email: string;
  company: string;
};

export function loadRegisterDraft(
  storage: Pick<Storage, 'getItem'> | null | undefined = globalThis.sessionStorage
): RegisterDraft | null {
  if (!storage) {
    return null;
  }
  try {
    const raw = storage.getItem(REGISTER_DRAFT_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<RegisterDraft>;
    return {
      email: typeof parsed.email === 'string' ? parsed.email : '',
      company: typeof parsed.company === 'string' ? parsed.company : '',
    };
  } catch {
    return null;
  }
}

export function saveRegisterDraft(
  draft: RegisterDraft,
  storage: Pick<Storage, 'setItem'> | null | undefined = globalThis.sessionStorage
) {
  if (!storage) {
    return;
  }
  storage.setItem(
    REGISTER_DRAFT_KEY,
    JSON.stringify({
      email: draft.email || '',
      company: draft.company || '',
    })
  );
}

export function clearRegisterDraft(
  storage: Pick<Storage, 'removeItem'> | null | undefined = globalThis.sessionStorage
) {
  storage?.removeItem(REGISTER_DRAFT_KEY);
}
