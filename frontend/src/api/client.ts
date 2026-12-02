import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';

export const API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:8000/api/v1';

/** Default timeout for ordinary CRUD requests. */
export const DEFAULT_TIMEOUT_MS = 15_000;
/** RAG chat/summarize/reindex can take 60-90 s on a CPU-only LLM host. */
export const RAG_TIMEOUT_MS = 120_000;
/** Accurate-mode questions also rerank passages on the CPU (about 35 s more). */
export const RAG_ACCURATE_TIMEOUT_MS = 180_000;

export const apiClient = axios.create({
  baseURL: API_BASE_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  timeout: DEFAULT_TIMEOUT_MS,
});

// Request Interceptor: Attach JWT Access Token
apiClient.interceptors.request.use(
  (config: InternalAxiosRequestConfig) => {
    const token = localStorage.getItem('scidocs_auth_token') || sessionStorage.getItem('scidocs_auth_token');
    if (isAuthEndpoint(config.url)) {
      // Sign-in, registration, refresh and logout need no access token, and an expired one
      // (e.g. while switching accounts) would make the server refuse the request.
      if (config.headers) delete config.headers.Authorization;
    } else if (token && !token.startsWith('jwt-') && config.headers) {
      // Only attach real cryptographic JWT tokens, never fake client-side mock strings
      config.headers.Authorization = `Bearer ${token}`;
    }
    // If sending FormData, delete Content-Type to allow browser to generate multipart boundary
    if (config.data instanceof FormData && config.headers) {
      if (typeof (config.headers as Record<string, unknown>).delete === 'function') {
        (config.headers as { delete: (h: string) => void }).delete('Content-Type');
        (config.headers as { delete: (h: string) => void }).delete('content-type');
      }
      delete config.headers['Content-Type'];
      delete config.headers['content-type'];
    }
    return config;
  },
  (error: AxiosError) => Promise.reject(error)
);

/** Fired on an unrecoverable 401; AuthProvider listens and returns the app to the login page. */
export const AUTH_EXPIRED_EVENT = 'scidocs:auth-expired';

const AUTH_KEYS = ['scidocs_auth_token', 'scidocs_refresh_token', 'scidocs_auth_user'];

export function clearStoredAuth(): void {
  for (const key of AUTH_KEYS) {
    localStorage.removeItem(key);
    sessionStorage.removeItem(key);
  }
  delete apiClient.defaults.headers.common.Authorization;
}

function isAuthEndpoint(url?: string): boolean {
  return !!url && /\/auth\/(token|token\/refresh|register|logout)\/?$/.test(url);
}

function sessionExpired(): void {
  clearStoredAuth();
  window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
}

const readStored = (key: string) => localStorage.getItem(key) || sessionStorage.getItem(key);

/** The session changed (signed out, or another login) while it was being renewed. */
class SessionChangedError extends Error {}

/**
 * Renews the access token. Every renewal replaces the refresh token and blocks the old one, so tabs that
 * share a login must not renew at the same time: the caller holds a lock across tabs where the browser
 * has one, and a token renewed by another tab in the meantime is simply used.
 */
async function renewAccessToken(oldAccess: string | null): Promise<string> {
  const stored = readStored('scidocs_auth_token');
  if (stored && stored !== oldAccess) return stored;
  const refresh = readStored('scidocs_refresh_token');
  if (!refresh) throw new SessionChangedError('Signed out while renewing the session');
  const store = localStorage.getItem('scidocs_refresh_token') ? localStorage : sessionStorage;

  let data: { access: string; refresh?: string };
  try {
    // The timeout also limits how long other tabs wait for the lock.
    const res = await axios.post(`${API_BASE_URL}/auth/token/refresh/`, { refresh }, { timeout: DEFAULT_TIMEOUT_MS });
    data = res.data;
  } catch (err) {
    const status = (err as AxiosError).response?.status;
    if (status === 400 || status === 401) {
      // Without locks, another tab may have just used this token: give it a moment to save the new one.
      for (let i = 0; i < 10; i += 1) {
        const access = readStored('scidocs_auth_token');
        const current = readStored('scidocs_refresh_token');
        if (current && current !== refresh && access && access !== oldAccess) return access;
        if (!navigator.locks) await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw err;
  }
  // Signed out (or someone else signed in) meanwhile: never bring the old session back.
  if (store.getItem('scidocs_refresh_token') !== refresh) {
    throw new SessionChangedError('The session changed while it was being renewed');
  }
  store.setItem('scidocs_auth_token', data.access);
  if (data.refresh) store.setItem('scidocs_refresh_token', data.refresh);
  return data.access;
}

/** One renewal at a time across tabs. `navigator.locks` only exists on HTTPS and localhost. */
function withRenewalLock(run: () => Promise<string>): Promise<string> {
  return navigator.locks ? navigator.locks.request('scidocs-token-renewal', run) : run();
}

let isRefreshing = false;
let failedQueue: Array<{
  resolve: (value?: unknown) => void;
  reject: (reason?: unknown) => void;
}> = [];

const processQueue = (error: AxiosError | null, token: string | null = null) => {
  failedQueue.forEach((prom) => {
    if (error) {
      prom.reject(error);
    } else {
      prom.resolve(token);
    }
  });
  failedQueue = [];
};

// Response Interceptor: Handle 401 & Refresh Token
apiClient.interceptors.response.use(
  (response) => response,
  async (error: AxiosError) => {
    const originalRequest = error.config as InternalAxiosRequestConfig & { _retry?: boolean };

    if (error.response?.status === 401 && originalRequest && !originalRequest._retry) {
      const refreshToken = localStorage.getItem('scidocs_refresh_token') || sessionStorage.getItem('scidocs_refresh_token');

      // Wrong credentials on login/register are reported by the caller, not treated as an expired session
      if (isAuthEndpoint(originalRequest.url) && !originalRequest.url?.endsWith('/auth/token/refresh/')) {
        return Promise.reject(error);
      }
      if (!refreshToken || refreshToken.startsWith('jwt-') || originalRequest.url?.endsWith('/auth/token/refresh/')) {
        // No way to renew the session: clear it and send the user back to the login page
        sessionExpired();
        return Promise.reject(error);
      }

      // Every retry below happens at most once per request (prevents refresh loops).
      originalRequest._retry = true;

      if (isRefreshing) {
        return new Promise((resolve, reject) => {
          failedQueue.push({ resolve, reject });
        }).then((token) => {
          if (originalRequest.headers) {
            originalRequest.headers.Authorization = `Bearer ${token}`;
          }
          return apiClient(originalRequest);
        });
      }

      // The request was sent with an access token that has since been replaced (another request
      // already refreshed it): retry with the current token instead of rotating the refresh token again.
      const currentAccess = localStorage.getItem('scidocs_auth_token') || sessionStorage.getItem('scidocs_auth_token');
      const sentAuth = originalRequest.headers?.Authorization;
      if (currentAccess && typeof sentAuth === 'string' && sentAuth !== `Bearer ${currentAccess}`) {
        originalRequest.headers.Authorization = `Bearer ${currentAccess}`;
        return apiClient(originalRequest);
      }

      isRefreshing = true;

      try {
        const newAccessToken = await withRenewalLock(() => renewAccessToken(currentAccess));
        apiClient.defaults.headers.common.Authorization = `Bearer ${newAccessToken}`;
        processQueue(null, newAccessToken);

        if (originalRequest.headers) {
          originalRequest.headers.Authorization = `Bearer ${newAccessToken}`;
        }
        return apiClient(originalRequest);
      } catch (refreshError) {
        processQueue(refreshError as AxiosError, null);
        // Only a rejected refresh token ends the session; a network or server error must not log the user out.
        const refreshStatus = (refreshError as AxiosError).response?.status;
        if (refreshStatus === 400 || refreshStatus === 401) sessionExpired();
        return Promise.reject(refreshError);
      } finally {
        isRefreshing = false;
      }
    }

    return Promise.reject(error);
  }
);

export default apiClient;
