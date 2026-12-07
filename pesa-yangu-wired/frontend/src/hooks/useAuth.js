/**
 * frontend/src/hooks/useAuth.js
 * Manages authentication state across the app.
 * Exposes: user, plan, loading, login, register, logout
 */
import { useState, useEffect, useCallback } from "react";
import { authApi } from "../lib/api";

export function useAuth() {
  const [user,    setUser]    = useState(null);
  const [loading, setLoading] = useState(true); // true while checking stored token

  // On mount: if a token exists, validate it by fetching /auth/me
  useEffect(() => {
    const token = localStorage.getItem("py_access_token");
    if (!token) { setLoading(false); return; }
    authApi.me()
      .then((data) => setUser(data.user))
      .catch(() => {
        localStorage.removeItem("py_access_token");
        localStorage.removeItem("py_refresh_token");
      })
      .finally(() => setLoading(false));
  }, []);

  // Listen for the 401-logout signal from the axios interceptor
  useEffect(() => {
    const handler = () => {
      sessionStorage.removeItem("py_unlocked");
      window.dispatchEvent(new Event("py:lock"));
      setUser(null);
    };
    window.addEventListener("py:logout", handler);
    return () => window.removeEventListener("py:logout", handler);
  }, []);

  const login = useCallback(async (email, password) => {
    const data = await authApi.login({ email, password });
    sessionStorage.removeItem("py_unlocked");
    window.dispatchEvent(new Event("py:lock"));
    localStorage.setItem("py_access_token",  data.accessToken);
    localStorage.setItem("py_refresh_token", data.refreshToken);
    setUser(data.user);
    return data.user;
  }, []);

  const loginPin = useCallback(async (email, pin) => {
    const data = await authApi.loginPin({ email, pin });
    sessionStorage.setItem("py_unlocked", "1");
    window.dispatchEvent(new Event("py:unlock"));
    localStorage.setItem("py_access_token", data.accessToken);
    localStorage.setItem("py_refresh_token", data.refreshToken);
    setUser(data.user);
    return data.user;
  }, []);

  const loginPasskey = useCallback(async (challenge, credential) => {
    const data = await authApi.loginPasskey({ challenge, credential });
    sessionStorage.setItem("py_unlocked", "1");
    window.dispatchEvent(new Event("py:unlock"));
    localStorage.setItem("py_access_token", data.accessToken);
    localStorage.setItem("py_refresh_token", data.refreshToken);
    setUser(data.user);
    return data.user;
  }, []);

  const register = useCallback(async (email, password, full_name, invite_code) => {
    const data = await authApi.register({ email, password, full_name, invite_code: invite_code || undefined });
    sessionStorage.removeItem("py_unlocked");
    window.dispatchEvent(new Event("py:lock"));
    localStorage.setItem("py_access_token",  data.accessToken);
    localStorage.setItem("py_refresh_token", data.refreshToken);
    setUser(data.user);
    return data.user;
  }, []);

  const logout = useCallback(async () => {
    await authApi.logout();
    sessionStorage.removeItem("py_unlocked");
    window.dispatchEvent(new Event("py:lock"));
    setUser(null);
  }, []);

  const updateUser = useCallback((patch) => {
    setUser((u) => u ? { ...u, ...patch } : u);
  }, []);

  return {
    user,
    plan:    user?.plan || "free",
    loading,
    login,
    loginPin,
    loginPasskey,
    register,
    logout,
    updateUser,
    isAuthenticated: !!user,
  };
}
