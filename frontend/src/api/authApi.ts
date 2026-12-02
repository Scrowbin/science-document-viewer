import axios from 'axios';
import apiClient, { API_BASE_URL, DEFAULT_TIMEOUT_MS } from './client';
import type { LoginCredentials, RegisterData, User } from '../types/auth';

export interface TokenResponse {
  access: string;
  refresh: string;
}

interface ProfileResponse {
  id: string | number;
  username: string;
  email: string;
  institution?: string;
  date_joined?: string;
}

/** Profile as stored by the backend; an empty institution stays empty (the user menu hides it). */
function mapProfile(profile: ProfileResponse): User {
  return {
    id: String(profile.id),
    name: profile.username,
    email: profile.email,
    institution: profile.institution || '',
    role: 'Researcher',
    createdAt: profile.date_joined || new Date().toISOString(),
  };
}

export interface RegisterResponse {
  user: ProfileResponse;
  tokens: {
    access: string;
    refresh: string;
  };
}

export const authApi = {
  /**
   * Login with username or email + password to obtain JWT tokens.
   */
  async login(credentials: LoginCredentials): Promise<{ user: User; tokens: TokenResponse }> {
    // Django's TokenObtainPairView expects 'username' and 'password'
    // If the user typed an email, we pass it as username
    const usernameOrEmail = credentials.email || '';
    const res = await apiClient.post<TokenResponse>('/auth/token/', {
      username: usernameOrEmail,
      password: credentials.password,
    });

    // Nothing is stored here: AuthContext saves the session only once the sign-in has fully
    // succeeded, so a failed "Switch Account" attempt leaves the current session in place.
    const tokens = res.data;
    const meRes = await axios.get<ProfileResponse>(`${API_BASE_URL}/auth/me/`, {
      headers: { Authorization: `Bearer ${tokens.access}` },
      timeout: DEFAULT_TIMEOUT_MS,
    });
    return { user: mapProfile(meRes.data), tokens };
  },

  /**
   * Register a new user account.
   */
  async register(data: RegisterData): Promise<{ user: User; tokens: TokenResponse }> {
    // The form asks for a full name, the server for a username: keep only the characters Django allows.
    const toUsername = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_.@+-]/gu, '');
    const base = (toUsername(data.name) || toUsername(data.email.split('@')[0]) || 'user').slice(0, 140);
    const send = (username: string) => apiClient.post<RegisterResponse>('/auth/register/', {
      username,
      email: data.email,
      password: data.password,
      institution: data.institution?.trim() || '',
    });
    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await send(attempt === 0 ? base : `${base}_${Math.floor(1000 + Math.random() * 9000)}`);
        break;
      } catch (err) {
        // Two people with the same name: only the derived username is taken, so add a number.
        const fields = axios.isAxiosError(err) && err.response?.status === 400 ? err.response.data : null;
        const onlyNameTaken = fields && typeof fields === 'object' && Object.keys(fields).join() === 'username'
          && /already exists/i.test(String((fields as { username?: unknown }).username));
        if (!onlyNameTaken || attempt >= 3) throw err;
      }
    }

    const { user: registeredUser, tokens } = res.data;
    return { user: mapProfile(registeredUser), tokens };  // stored by AuthContext
  },

  /**
   * Get current authenticated user details.
   */
  async getMe(): Promise<User> {
    const res = await apiClient.get<ProfileResponse>('/auth/me/');
    return mapProfile(res.data);
  },

  /**
   * Blacklists the current refresh token on the backend. Reads the token synchronously, so the caller
   * can clear local storage right away. Sent without the access token, which may already have expired.
   */
  async logout(
    refreshToken = localStorage.getItem('scidocs_refresh_token') || sessionStorage.getItem('scidocs_refresh_token'),
  ): Promise<void> {
    if (!refreshToken) return;
    try {
      await axios.post(`${API_BASE_URL}/auth/logout/`, { refresh: refreshToken }, { timeout: DEFAULT_TIMEOUT_MS });
    } catch {
      // Silently ignore network / offline errors during logout
    }
  },
};

export default authApi;

