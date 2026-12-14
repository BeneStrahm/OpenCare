import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';
import { api, type RegisterOptions } from '../lib/api';
import { applyServerLanguage } from '../lib/language';
import i18n from '../i18n';
import { clearRecordingsForCurrentUser, kick, pendingRecordingsForCurrentUser } from '../lib/consultationUploader';

interface User {
    id: string;
    username: string;
    name: string;
    avatar_url?: string | null;
    language?: string;
    /** Farbe der einfachen Ansicht (lib/viewColors.ts), null = Standard */
    view_color?: string | null;
}

interface AuthContextType {
    user: User | null;
    loading: boolean;
    login: (username: string, password: string) => Promise<void>;
    register: (password: string, options: RegisterOptions) => Promise<void>;
    refreshToken: () => Promise<void>;
    logout: () => void;
    isAuthenticated: boolean;
    updateProfile: (data: { name?: string; avatar_url?: string | null }) => Promise<void>;
    /** Block D: Farbe der einfachen Ansicht am eigenen Konto speichern. */
    updateViewColor: (color: string | null) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);
const AUTH_EXPIRED_EVENT = 'opencare:auth-expired';
const IS_DEMO = Boolean(import.meta.env.VITE_DEMO);
// Anmeldung verlaengern: Token gilt 7 Tage (server/src/middleware/auth.ts).
// Ist es aelter als einen Tag, holt die App ein neues. Wer die App mindestens
// einmal pro Woche oeffnet, bleibt so angemeldet.
const TOKEN_RENEW_AFTER_MS = 24 * 60 * 60 * 1000;
const TOKEN_CHECK_INTERVAL_MS = 60 * 60 * 1000;

/** Ausstellungszeit (iat) aus dem Token lesen, ohne Pruefung (die macht der Server). */
const tokenIssuedAtMs = (token: string): number | null => {
    try {
        const part = token.split('.')[1];
        if (!part) return null;
        const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
        const iat = JSON.parse(json)?.iat;
        return typeof iat === 'number' ? iat * 1000 : null;
    } catch {
        return null;
    }
};

const readStoredUser = (): User | null => {
    try {
        const raw = localStorage.getItem('user');
        return raw ? (JSON.parse(raw) as User) : null;
    } catch {
        return null;
    }
};

export const AuthProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        let mounted = true;

        const clearSession = () => {
            api.logout();
            localStorage.removeItem('user');
            if (mounted) {
                setUser(null);
            }
        };

        const onAuthExpired = () => {
            clearSession();
        };

        window.addEventListener(AUTH_EXPIRED_EVENT, onAuthExpired);

        const bootstrapSession = async () => {
            const token = api.getToken();
            // In the static demo there is no real auth: load the seeded user directly.
            if (!token && !IS_DEMO) {
                if (mounted) {
                    setLoading(false);
                }
                return;
            }

            try {
                const response = await api.get<{ success: boolean; data: { user: User } }>('/api/auth/me');
                if (!mounted) {
                    return;
                }

                if (response.success && response.data?.user) {
                    setUser(response.data.user);
                    localStorage.setItem('user', JSON.stringify(response.data.user));
                    // Once per session load: reconcile UI language with the account.
                    applyServerLanguage(response.data.user.language);
                } else {
                    clearSession();
                }
            } catch (error) {
                // Server nicht erreichbar (offline, Neustart): angemeldet bleiben
                // und den gespeicherten Nutzer zeigen. Ein abgelaufenes Token (401)
                // meldet api.ts ueber AUTH_EXPIRED_EVENT, das meldet dann ab.
                console.error('Failed to restore session:', error);
                const stored = api.getToken() ? readStoredUser() : null;
                if (stored && mounted) {
                    setUser(stored);
                } else {
                    clearSession();
                }
            } finally {
                if (mounted) {
                    setLoading(false);
                }
            }
        };

        const renewTokenIfDue = async () => {
            if (IS_DEMO || !navigator.onLine) return;
            const token = api.getToken();
            if (!token) return;
            const issuedAt = tokenIssuedAtMs(token);
            if (issuedAt !== null && Date.now() - issuedAt < TOKEN_RENEW_AFTER_MS) return;
            try {
                const response = await api.refreshToken();
                if (mounted && response.success && response.user) {
                    setUser(response.user);
                    localStorage.setItem('user', JSON.stringify(response.user));
                }
            } catch (error) {
                // Kein Netz oder Serverfehler: spaeter erneut versuchen.
                console.warn('[auth] token renewal failed:', error);
            }
        };

        void bootstrapSession().then(renewTokenIfDue);
        const renewTimer = window.setInterval(() => void renewTokenIfDue(), TOKEN_CHECK_INTERVAL_MS);
        const onOnline = () => void renewTokenIfDue();
        const onVisible = () => {
            if (document.visibilityState === 'visible') void renewTokenIfDue();
        };
        window.addEventListener('online', onOnline);
        document.addEventListener('visibilitychange', onVisible);

        return () => {
            mounted = false;
            window.clearInterval(renewTimer);
            window.removeEventListener('online', onOnline);
            document.removeEventListener('visibilitychange', onVisible);
            window.removeEventListener(AUTH_EXPIRED_EVENT, onAuthExpired);
        };
    }, []);

    const login = async (username: string, password: string) => {
        const response = await api.login(username, password);
        if (response.success && response.user) {
            setUser(response.user);
            localStorage.setItem('user', JSON.stringify(response.user));
            applyServerLanguage(response.user.language);
        }
    };

    const register = async (password: string, options: RegisterOptions) => {
        const response = await api.register(password, options);
        if (response.success && response.user) {
            setUser(response.user);
            localStorage.setItem('user', JSON.stringify(response.user));
            applyServerLanguage(response.user.language);
        }
    };

    const refreshToken = async () => {
        const response = await api.refreshToken();
        if (response.success && response.user) {
            setUser(response.user);
            localStorage.setItem('user', JSON.stringify(response.user));
        }
    };

    const logout = () => {
        void logoutChecked();
    };

    // Vor dem Abmelden: wartende Aufnahmen von Arztgespraechen hochladen. Was
    // dann noch wartet, wird nur nach ausdruecklicher Bestaetigung geloescht.
    const logoutChecked = async () => {
        try {
            if (await pendingRecordingsForCurrentUser() > 0) {
                await kick();
                const left = await pendingRecordingsForCurrentUser();
                if (left > 0) {
                    if (!window.confirm(i18n.t('consultations:logout.pending', { count: left }))) return;
                    await clearRecordingsForCurrentUser();
                }
            }
        } catch (error) {
            console.warn('[auth] pending recordings check failed:', error);
        }
        doLogout();
    };

    const doLogout = () => {
        api.logout();
        setUser(null);
        localStorage.removeItem('user');
        // Purge le cache des reponses API (donnees de sante) dans le service
        // worker: sur un appareil partage, elles ne doivent pas rester lisibles
        // hors ligne pour le prochain utilisateur.
        navigator.serviceWorker?.controller?.postMessage({ type: 'PURGE_API_CACHE' });
    };

    const updateProfile = async (data: { name?: string; avatar_url?: string | null }) => {
        const response = await api.put<{ success: boolean; data: { user: User } }>('/api/auth/profile', data);
        if (response.success && response.data?.user) {
            setUser(response.data.user);
            localStorage.setItem('user', JSON.stringify(response.data.user));
        }
    };

    const updateViewColor = async (color: string | null) => {
        const response = await api.put<{ success: boolean; data: { user: User } }>('/api/auth/view-color', { color });
        if (response.success && response.data?.user) {
            setUser(response.data.user);
            localStorage.setItem('user', JSON.stringify(response.data.user));
        }
    };

    return (
        <AuthContext.Provider
            value={{
                user,
                loading,
                login,
                register,
                refreshToken,
                logout,
                isAuthenticated: !!user,
                updateProfile,
                updateViewColor,
            }}
        >
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => {
    const context = useContext(AuthContext);
    if (context === undefined) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
};
