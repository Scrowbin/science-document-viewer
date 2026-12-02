import React, { useState, useEffect, useCallback, useRef } from 'react';
import { isAxiosError } from 'axios';
import { AuthContext } from './AuthContextDefinition';
import type {
  User,
  LoginCredentials,
  RegisterData,
  AuthState,
  AuthContextType,
} from '../types/auth';

import { authApi } from '../api/authApi';
import { AUTH_EXPIRED_EVENT, clearStoredAuth } from '../api/client';

const STORAGE_USER_KEY = 'scidocs_auth_user';
const STORAGE_TOKEN_KEY = 'scidocs_auth_token';
const STORAGE_REFRESH_KEY = 'scidocs_refresh_token';
/** Legacy client-side "demo account" registry (held plain-text passwords). Removed; purged on load. */
const LEGACY_USERS_REGISTRY_KEY = 'scidocs_registered_users';

// Password reset needs a backend email flow that doesn't exist yet; don't pretend it worked.
const PASSWORD_RESET_UNAVAILABLE = {
  success: false,
  message: 'Password reset is not available yet. Please contact the administrator.',
};

const LOGGED_OUT: AuthState = { user: null, token: null, isAuthenticated: false, isLoading: false, error: null };

/** Old builds issued fake client-side tokens ("jwt-...") the backend never accepts. */
function isFakeToken(token: string | null): boolean {
  return !!token && token.startsWith('jwt-');
}

function apiErrorMessage(err: unknown, fallback: string): string {
  if (isAxiosError(err)) {
    if (!err.response) return 'Cannot reach the server. Check that the backend is running.';
    const status = err.response.status;
    const data = err.response.data as Record<string, unknown> | undefined;
    if (status === 401) return 'Incorrect username/email or password.';
    if (status === 429) {
      const retryAfter = Number(err.response.headers?.['retry-after']);
      return Number.isFinite(retryAfter) && retryAfter > 0
        ? `Too many attempts. Please wait ${Math.ceil(retryAfter)} seconds and try again.`
        : 'Too many attempts. Please wait a moment and try again.';
    }
    if (data && typeof data === 'object') {
      // The username is derived from the name, so another field's error is the one to report.
      const keys = Object.keys(data);
      const first = data[keys.find((k) => k !== 'username') ?? keys[0]];
      if (typeof first === 'string') return first;
      if (Array.isArray(first) && typeof first[0] === 'string') return first[0];
    }
    return `${fallback} (HTTP ${status}).`;
  }
  return fallback;
}

/** Keeps tokens in exactly one storage: localStorage when "remember me", otherwise sessionStorage. */
function persistSession(user: User, access: string, refresh: string, remember: boolean): void {
  clearStoredAuth();
  const store = remember ? localStorage : sessionStorage;
  store.setItem(STORAGE_USER_KEY, JSON.stringify(user));
  store.setItem(STORAGE_TOKEN_KEY, access);
  store.setItem(STORAGE_REFRESH_KEY, refresh);
}

/**
 * Saves a new session in place of the current one. A signed-in user can sign in or register
 * another account ("Switch Account"): the replaced refresh token is blacklisted, as on Sign Out.
 */
function switchSession(user: User, access: string, refresh: string, remember: boolean): void {
  const previousRefresh = localStorage.getItem(STORAGE_REFRESH_KEY) || sessionStorage.getItem(STORAGE_REFRESH_KEY);
  persistSession(user, access, refresh, remember);
  if (previousRefresh && previousRefresh !== refresh) void authApi.logout(previousRefresh);
}

/** A failed sign-in or registration shows its error; an existing session stays signed in. */
function failedAttempt(prev: AuthState, error: string): AuthState {
  return prev.isAuthenticated && prev.user ? { ...prev, isLoading: false, error } : { ...LOGGED_OUT, error };
}

/** The saved login (remembered, or of this tab only), or logged out. */
function readStoredAuth(): AuthState {
  try {
    const storedUser = localStorage.getItem(STORAGE_USER_KEY) || sessionStorage.getItem(STORAGE_USER_KEY);
    const storedToken = localStorage.getItem(STORAGE_TOKEN_KEY) || sessionStorage.getItem(STORAGE_TOKEN_KEY);
    if (isFakeToken(storedToken)) {
      clearStoredAuth();
      return LOGGED_OUT;
    }
    if (storedUser && storedToken) {
      return { user: JSON.parse(storedUser), token: storedToken, isAuthenticated: true, isLoading: false, error: null };
    }
  } catch (e) {
    console.error('Failed to parse cached auth state:', e);
  }
  // Default: unauthenticated user. Explicit login is required.
  return LOGGED_OUT;
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [authState, setAuthState] = useState<AuthState>(() => {
    try {
      localStorage.removeItem(LEGACY_USERS_REGISTRY_KEY);
    } catch {
      // storage unavailable: readStoredAuth reports it
    }
    return readStoredAuth();
  });

  // Tabs share a remembered login. Follow a sign-in or sign-out in another tab: otherwise this tab would
  // keep showing one user's library while its requests are sent as another user.
  const userIdRef = useRef<string | null>(authState.user?.id ?? null);
  useEffect(() => {
    userIdRef.current = authState.user?.id ?? null;
  }, [authState.user]);
  useEffect(() => {
    let timer: number | undefined;
    const onStorage = (e: StorageEvent) => {
      const isAuthKey = e.key === null || e.key === STORAGE_USER_KEY || e.key === STORAGE_TOKEN_KEY;
      if (e.storageArea !== localStorage || !isAuthKey) return;
      // Signing in writes several keys: wait until they are all there.
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const next = readStoredAuth();
        const nextId = next.user?.id ?? null;
        if (nextId === userIdRef.current) return;
        if (nextId && userIdRef.current) window.location.reload(); // drops everything loaded for the old user
        else setAuthState(next);
      }, 100);
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  // The API client signals an unrecoverable 401 (expired or invalid session): go back to logged out,
  // which sends the user to the login page.
  useEffect(() => {
    const onExpired = () =>
      setAuthState({ ...LOGGED_OUT, error: 'Your session has expired. Please sign in again.' });
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, []);

  const clearError = useCallback(() => {
    setAuthState((prev) => ({ ...prev, error: null }));
  }, []);

  /** Log in against the Django API (JWT). There is no offline or demo fallback. */
  const login = useCallback(async (credentials: LoginCredentials): Promise<boolean> => {
    setAuthState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      const { user, tokens } = await authApi.login(credentials);
      switchSession(user, tokens.access, tokens.refresh, !!credentials.rememberMe);
      setAuthState({ user, token: tokens.access, isAuthenticated: true, isLoading: false, error: null });
      return true;
    } catch (err) {
      setAuthState((prev) => failedAttempt(prev, apiErrorMessage(err, 'Sign-in failed')));
      return false;
    }
  }, []);

  /** Register against the Django API. There is no offline or demo fallback. */
  const register = useCallback(async (data: RegisterData): Promise<boolean> => {
    setAuthState((prev) => ({ ...prev, isLoading: true, error: null }));
    try {
      const { user, tokens } = await authApi.register(data);
      switchSession(user, tokens.access, tokens.refresh, true);
      setAuthState({ user, token: tokens.access, isAuthenticated: true, isLoading: false, error: null });
      return true;
    } catch (err) {
      // The username is derived from the Full Name field, so report username errors in those terms.
      // Other problems (such as an email already in use) come first: the name alone is then not the cause.
      const fields = isAxiosError(err) ? (err.response?.data as Record<string, unknown> | undefined) : undefined;
      const nameRejected = !!fields?.username && Object.keys(fields).length === 1;
      const message = nameRejected
        ? 'This full name is already taken or cannot be used. Please enter a different name.'
        : apiErrorMessage(err, 'Registration failed');
      setAuthState((prev) => failedAttempt(prev, message));
      return false;
    }
  }, []);

  /** Log out current user (calls server-side blacklist & clears storage) */
  const logout = useCallback(async () => {
    // Leave the session immediately; the server-side blacklist call finishes in the background.
    const blacklist = authApi.logout();
    clearStoredAuth();
    setAuthState(LOGGED_OUT);
    await blacklist;
  }, []);

  const requestPasswordReset = useCallback(async () => PASSWORD_RESET_UNAVAILABLE, []);
  const confirmPasswordReset = useCallback(async () => PASSWORD_RESET_UNAVAILABLE, []);

  const value: AuthContextType = {
    ...authState,
    login,
    register,
    logout,
    requestPasswordReset,
    confirmPasswordReset,
    clearError,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
