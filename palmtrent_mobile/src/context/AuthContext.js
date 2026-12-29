import React, { createContext, useState, useEffect } from 'react';
import apiService from '../services/apiService'; // Import the service directly
import pushNotificationService from '../services/pushNotificationService';
import socketService from '../services/socketService';

// Create Auth Context
const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [isInitializing, setIsInitializing] = useState(true);
  const [isLoading, setIsLoading] = useState(false);

  // Load user on app start
  useEffect(() => {
    loadUser();
    // A 401 on any authenticated request clears the stored token; drop the
    // in-memory user too so the app returns to the login screen.
    apiService.onSessionExpired = () => {
      socketService.disconnect();
      setUser(null);
    };
    return () => {
      apiService.onSessionExpired = null;
    };
  }, []);

  useEffect(() => {
    if (!user) return;

    const syncPushNotifications = async () => {
      const pushEnabled = user.preferences?.notifications?.push !== false;

      if (pushEnabled) {
        await pushNotificationService.registerForPushNotifications();
      } else {
        await pushNotificationService.unregister();
      }
    };

    syncPushNotifications();
  }, [user?._id, user?.preferences?.notifications?.push]);

  const loadUser = async () => {
    try {
      setIsInitializing(true);
      const token = await apiService.getToken();
      if (!token) {
        setUser(null);
        return;
      }

      const response = await apiService.getCurrentUser();
      if (response.success) {
        setUser(response.data?.user || response.data);
      }
    } catch (error) {
      console.error('Error loading user:', error);
      // Only sign out when the session is actually invalid. A cold start with
      // no signal (or a slow server) should keep the user signed in using the
      // profile cached at last login instead of throwing them out.
      const stillHasToken = await apiService.getToken();
      const cachedUser = stillHasToken ? await apiService.getUserData() : null;
      if (cachedUser) {
        setUser(cachedUser);
      } else {
        await logout();
      }
    } finally {
      setIsInitializing(false);
    }
  };

  const signIn = async (credentials) => {
    setIsLoading(true);
    try {
      const response = await apiService.login(credentials);
      if (response.success) {
        await apiService.setToken(response.data.token);
        setUser(response.data.user);
        return response.data.user;
      }
    } catch (error) {
      throw error;
    } finally {
      setIsLoading(false);
    }
  };

  const signUp = async (userData) => {
    setIsLoading(true);
    try {
      const response = await apiService.register(userData);
      if (response.success) {
        await apiService.setToken(response.data.token);
        setUser(response.data.user);
        return response.data.user;
      }
    } catch (error) {
      throw error;
    } finally {
      setIsLoading(false);
    }
  };

  const sendOTP = async (phone) => {
    setIsLoading(true);
    try {
      const response = await apiService.sendVerificationCode(phone);
      if (response.success) {
        return response;
      }
    } catch (error) {
      throw error;
    } finally {
      setIsLoading(false);
    }
  };

  const verifyOTP = async (phone, code) => {
    setIsLoading(true);
    try {
      const response = await apiService.verifyCode(phone, code);
      if (response.success) {
        return response;
      }
    } catch (error) {
      throw error;
    } finally {
      setIsLoading(false);
    }
  };

  const forgotPassword = async (email) => {
    setIsLoading(true);
    try {
      const response = await apiService.forgotPassword(email);
      if (response.success) {
        return response;
      }
    } catch (error) {
      throw error;
    } finally {
      setIsLoading(false);
    }
  };

  const logout = async () => {
    await pushNotificationService.unregister();
    // Drop the realtime connection so the next user does not inherit a
    // socket authenticated as this one.
    socketService.disconnect();
    await apiService.removeToken();
    setUser(null);
  };

  // Re-fetch the profile in place (e.g. after verification is approved)
  // without the full-screen startup state that loadUser triggers.
  const refreshUser = async () => {
    try {
      const response = await apiService.getCurrentUser();
      if (response.success && response.data) {
        setUser(response.data?.user || response.data);
      }
    } catch (error) {
      console.warn('Refresh user failed:', error.message);
    }
  };

  const updateUser = (updatedData) => {
    setUser(prev => ({ ...prev, ...updatedData }));
  };

  const authContextValue = {
    user,
    isLoading,
    isInitializing,
    isAuthenticated: !!user,
    signIn,
    signUp,
    sendOTP,
    verifyOTP,
    forgotPassword,
    logout,
    updateUser,
    refreshUser,
    loadUser
  };

  return (
    <AuthContext.Provider value={authContextValue}>
      {children}
    </AuthContext.Provider>
  );
};

export default AuthContext;
