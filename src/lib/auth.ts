import {
  InteractionRequiredAuthError,
  PublicClientApplication,
  type AccountInfo,
} from '@azure/msal-browser';
import { MAIL_SCOPES, SCOPES, getClientId, redirectUri } from './config';

// Sign-in with the Microsoft identity platform via MSAL.js.
// "common" authority = personal Microsoft accounts AND work or school accounts.
// Tokens live in sessionStorage (spec: "kept in session storage, not long-term on the device").

let pca: PublicClientApplication | null = null;
let ready: Promise<AccountInfo | null> | null = null;

export function authConfigured() {
  return !!getClientId();
}

export function initAuth(): Promise<AccountInfo | null> {
  if (ready) return ready;
  ready = (async () => {
    const clientId = getClientId();
    if (!clientId) return null;
    pca = new PublicClientApplication({
      auth: {
        clientId,
        authority: 'https://login.microsoftonline.com/common',
        redirectUri: redirectUri(),
        postLogoutRedirectUri: redirectUri(),
        navigateToLoginRequestUrl: false,
      },
      cache: { cacheLocation: 'sessionStorage' },
    });
    await pca.initialize();
    try {
      const res = await pca.handleRedirectPromise();
      if (res?.account) pca.setActiveAccount(res.account);
    } catch (e) {
      console.warn('Sign-in redirect could not be completed', e);
    }
    if (!pca.getActiveAccount()) {
      const all = pca.getAllAccounts();
      if (all.length) pca.setActiveAccount(all[0]);
    }
    return pca.getActiveAccount();
  })();
  return ready;
}

export function activeAccount(): AccountInfo | null {
  return pca?.getActiveAccount() ?? null;
}

/** Microsoft's redirect drops the page's #route; remember it so the app can come back to the same screen. */
function rememberRoute() {
  try {
    if (window.location.hash.startsWith('#/')) sessionStorage.setItem('inventory.returnTo', window.location.hash);
  } catch {
    /* ignore */
  }
}

export function takeReturnRoute(): string | null {
  try {
    const r = sessionStorage.getItem('inventory.returnTo');
    sessionStorage.removeItem('inventory.returnTo');
    return r;
  } catch {
    return null;
  }
}

/**
 * Sign in. With an email (e.g. a Gmail address) Microsoft goes straight to that account,
 * or offers to create a free Microsoft account for that same address if there isn't one.
 */
export async function signIn(opts: { email?: string } = {}): Promise<void> {
  rememberRoute();
  await initAuth();
  if (!pca) throw new Error('The app has no Microsoft client ID yet.');
  const email = opts.email?.trim();
  if (email) {
    try {
      localStorage.setItem('inventory.lastEmail', email);
    } catch {
      /* ignore */
    }
    await pca.loginRedirect({ scopes: SCOPES, loginHint: email, prompt: 'login' });
  } else await pca.loginRedirect({ scopes: SCOPES, prompt: 'select_account' });
}

export async function signOut(): Promise<void> {
  await initAuth();
  if (!pca) return;
  const account = pca.getActiveAccount() ?? undefined;
  // Local data stays on the phone; the app just forgets who is signed in.
  const { setKV } = await import('./db');
  await setKV('currentUserId', null);
  await setKV('accountHomeId', null);
  await pca.logoutRedirect({ account });
}

/** Returns an access token, or null if the user needs to sign in again. Never opens a window by itself. */
export async function getToken(scopes: string[] = SCOPES): Promise<string | null> {
  await initAuth();
  const account = pca?.getActiveAccount();
  if (!pca || !account) return null;
  try {
    const r = await pca.acquireTokenSilent({ scopes, account });
    return r.accessToken;
  } catch (e) {
    if (e instanceof InteractionRequiredAuthError) return null;
    // Offline: MSAL can't refresh. Treat as "can't get a token right now".
    console.warn('Silent token failed', e);
    return null;
  }
}

/** One-off: ask Microsoft for permission to send email (the landlord approves it once). */
export async function requestMailConsent(): Promise<void> {
  await initAuth();
  if (!pca) return;
  const account = pca.getActiveAccount() ?? undefined;
  rememberRoute();
  await pca.acquireTokenRedirect({ scopes: MAIL_SCOPES, account });
}

/** A token for sending email, 'consent' if the landlord still has to allow it, or null if it can't be had right now (offline). */
export async function getMailToken(): Promise<string | 'consent' | null> {
  await initAuth();
  const account = pca?.getActiveAccount();
  if (!pca || !account) return null;
  try {
    return (await pca.acquireTokenSilent({ scopes: MAIL_SCOPES, account })).accessToken;
  } catch (e) {
    return e instanceof InteractionRequiredAuthError ? 'consent' : null;
  }
}
