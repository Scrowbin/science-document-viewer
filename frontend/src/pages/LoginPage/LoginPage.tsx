import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../../hooks/useAuth';
import styles from './LoginPage.module.css';
import {
  FaBookBookmark,
  FaEnvelope,
  FaLock,
  FaEye,
  FaEyeSlash,
  FaArrowRight,
  FaCircleExclamation,
} from 'react-icons/fa6';


export function LoginPage() {
  const navigate = useNavigate();
  const { login, error, isLoading, clearError, isAuthenticated, user } = useAuth();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [localError, setLocalError] = useState<string | null>(null);

  // Errors are cleared when leaving through a link below, not on unmount: StrictMode's simulated
  // unmount would otherwise erase the "session expired" message as soon as this page appears.
  const leaveTo = (path: string) => {
    clearError();
    navigate(path);
  };

  // A signed-in user may open this page on purpose ("Switch Account" in the user menu), so it
  // shows the active session with a way back instead of redirecting; a successful sign-in
  // navigates home in handleSubmit.

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    if (!email.trim()) {
      setLocalError('Please enter your email address.');
      return;
    }
    if (!password) {
      setLocalError('Please enter your password.');
      return;
    }

    const success = await login({
      email: email.trim(),
      password,
      rememberMe,
    });

    if (success) {
      navigate('/');
    }
  };

  const displayedError = localError || error;

  return (
    <div className={styles.pageContainer}>
      <div className={styles.authCard}>
        {/* Brand Identity Header */}
        <div className={styles.brandHeader}>
          <div className={styles.brandLogoCircle}>
            <FaBookBookmark />
          </div>
          <h1 className={styles.brandTitle}>Welcome back</h1>
          <p className={styles.brandSubtitle}>
            Sign in to access your research papers and library
          </p>
        </div>

        {/* Active Session Notice */}
        {isAuthenticated && user && (
          <div className={styles.signedInNotice}>
            <div>
              Currently signed in as <strong>{user.name}</strong>.
            </div>
            <button
              type="button"
              className={styles.noticeReturnBtn}
              onClick={() => navigate('/')}
            >
              Return to Library &rarr;
            </button>
          </div>
        )}

        {/* Error Alert */}
        {displayedError && (
          <div className={styles.errorAlert} role="alert">
            <FaCircleExclamation />
            <span>{displayedError}</span>
          </div>
        )}

        {/* Login Form */}
        <form className={styles.form} onSubmit={handleSubmit} noValidate>
          <div className={styles.formGroup}>
            <label className={styles.label} htmlFor="email">
              Email Address
            </label>
            <div className={styles.inputWrapper}>
              <FaEnvelope className={styles.inputIcon} />
              <input
                id="email"
                type="email"
                className={styles.inputField}
                placeholder="name@university.edu"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                required
              />
            </div>
          </div>

          <div className={styles.formGroup}>
            <label className={styles.label} htmlFor="password">
              Password
            </label>
            <div className={styles.inputWrapper}>
              <FaLock className={styles.inputIcon} />
              <input
                id="password"
                type={showPassword ? 'text' : 'password'}
                className={styles.inputField}
                placeholder="Enter your password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
              <button
                type="button"
                className={styles.togglePasswordBtn}
                onClick={() => setShowPassword((prev) => !prev)}
                title={showPassword ? 'Hide password' : 'Show password'}
                aria-label="Toggle password visibility"
              >
                {showPassword ? <FaEyeSlash /> : <FaEye />}
              </button>
            </div>
          </div>

          {/* Options: Remember Me & Forgot Password */}
          <div className={styles.optionsRow}>
            <label className={styles.rememberLabel}>
              <input
                type="checkbox"
                className={styles.checkbox}
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
              />
              Remember me
            </label>

            <button
              type="button"
              className={styles.linkButton}
              onClick={() => leaveTo('/forgot-password')}
            >
              Forgot password?
            </button>
          </div>

          {/* Submit Action */}
          <button
            type="submit"
            className={styles.submitBtn}
            disabled={isLoading}
          >
            {isLoading ? (
              <span>Signing in...</span>
            ) : (
              <>
                <span>Sign In</span>
                <FaArrowRight />
              </>
            )}
          </button>
        </form>

        {/* Footer Navigation */}
        <div className={styles.footerText}>
          Don't have an account?{' '}
          <button
            type="button"
            className={styles.linkButton}
            onClick={() => leaveTo('/register')}
          >
            Create account
          </button>
        </div>
      </div>
    </div>
  );
}

export default LoginPage;
