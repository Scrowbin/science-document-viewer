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

    const tokens = res.data;
    localStorage.setItem('scidocs_auth_token', tokens.access);
    localStorage.setItem('scidocs_refresh_token', tokens.refresh);

    // Fetch user details with the newly acquired token
    const meRes = await apiClient.get<ProfileResponse>('/auth/me/');
    const user = mapProfile(meRes.data);

    localStorage.setItem('scidocs_auth_user', JSON.stringify(user));
    return { user, tokens };
  },

  /**
   * Register a new user account.
   */
  async register(data: RegisterData): Promise<{ user: User; tokens: TokenResponse }> {
    const username = data.name.trim().toLowerCase().replace(/\s+/g, '_') || data.email.split('@')[0];
    const res = await apiClient.post<RegisterResponse>('/auth/register/', {
      username,
      email: data.email,
      password: data.password,
      institution: data.institution?.trim() || '',
    });

    const { user: registeredUser, tokens } = res.data;
    localStorage.setItem('scidocs_auth_token', tokens.access);
    localStorage.setItem('scidocs_refresh_token', tokens.refresh);

    const user = mapProfile(registeredUser);

    localStorage.setItem('scidocs_auth_user', JSON.stringify(user));
    return { user, tokens };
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
  async logout(): Promise<void> {
    const refreshToken = localStorage.getItem('scidocs_refresh_token') || sessionStorage.getItem('scidocs_refresh_token');
    if (!refreshToken) return;
    try {
      await axios.post(`${API_BASE_URL}/auth/logout/`, { refresh: refreshToken }, { timeout: DEFAULT_TIMEOUT_MS });
    } catch {
      // Silently ignore network / offline errors during logout
    }
  },
};

export default authApi;

