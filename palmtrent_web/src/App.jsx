import { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import LandingPage from './pages/LandingPage';
import { clearSession, expireSessionIfIdle, SESSION_EXPIRED_PATH, startIdleWatcher } from './utils/session';
import './App.css';

const PalmTrentAdmin = lazy(() => import('./pages/PalmTrentAdmin'));
const ShipperDashboard = lazy(() => import('./pages/ShipperDashboard'));
const CorporateDashboard = lazy(() => import('./pages/CorporateDashboard'));
const TrailerOwnerDashboard = lazy(() => import('./pages/TrailerOwnerDashboard'));
const ResetPasswordPage = lazy(() => import('./pages/ResetPasswordPage'));
const ApiDocsPage = lazy(() => import('./pages/ApiDocsPage'));
const PaymentReturnPage = lazy(() => import('./pages/PaymentReturnPage'));
const PublicTrackingPage = lazy(() => import('./pages/PublicTrackingPage'));
const LegalPage = lazy(() => import('./pages/LegalPage'));
const ForceChangePasswordPage = lazy(() => import('./pages/ForceChangePasswordPage'));
const CourierConsole = lazy(() => import('./pages/CourierConsole'));
const HelpCenter = lazy(() => import('./pages/HelpCenter'));

const getRoleHomePath = (user) => {
  switch (user?.userType) {
    case 'admin':
      return '/admin';
    case 'clerk':
      return '/courier';
    case 'corporate':
      return '/corp';
    case 'trailer_owner':
    case 'rental_owner':
      return '/fleet';
    case 'transporter':
      return '/fleet';
    case 'driver':
      return '/fleet';
    case 'shipper':
    default:
      return '/shipper';
  }
};

const readStoredUser = () => {
  try {
    return JSON.parse(localStorage.getItem('palmtrent_user') || 'null');
  } catch {
    return null;
  }
};

const userHasRole = (user, allowed) => {
  if (!user) return false;
  const roles = new Set([user.userType, ...(user.roles || [])]);
  if (['main_admin', 'admin'].includes(user.platformRole)) roles.add('admin');
  return allowed.some(role => roles.has(role));
};

// Each dashboard is only for the account types that use it. Signed-out
// visitors go to the sign-in form; signed-in users of another type go home.
const RequireRole = ({ allow, path, children }) => {
  // A session left unused too long (e.g. the admin link opened a day later)
  // must sign in again.
  if (expireSessionIfIdle()) return <Navigate to={SESSION_EXPIRED_PATH} replace />;
  const user = readStoredUser();
  const token = localStorage.getItem('palmtrent_token');
  if (!token || !user) return <Navigate to="/?login=1" replace />;
  if (user.mustChangePassword) return <Navigate to="/change-password" replace />;
  if (userHasRole(user, allow)) return children;
  const home = getRoleHomePath(user);
  // An account type with no web dashboard (e.g. roadside_provider) would loop.
  if (home === path) {
    return (
      <div className="route-loader" role="alert">
        <span>This account type uses the Palmtrent mobile app. There is no web dashboard for it yet.</span>
        <button
          type="button"
          onClick={() => {
            clearSession();
            window.location.href = '/';
          }}
        >
          Sign out
        </button>
      </div>
    );
  }
  return <Navigate to={home} replace />;
};

const RoleRedirect = () => {
  if (expireSessionIfIdle()) return <Navigate to={SESSION_EXPIRED_PATH} replace />;
  const user = readStoredUser();
  const token = localStorage.getItem('palmtrent_token');
  if (!token || !user) return <LandingPage />;
  if (user.mustChangePassword) return <Navigate to="/change-password" replace />;
  return <Navigate to={getRoleHomePath(user)} replace />;
};

const RouteLoader = () => (
  <div className="route-loader" role="status" aria-live="polite">
    <div className="route-loader-mark" />
    <span>Loading Palmtrent...</span>
  </div>
);

// Floating "Help" link available on every page (hidden on the guide itself).
const HelpFab = () => {
  // Read the router location so the link reappears after in-app navigation away from /help
  const { pathname } = useLocation();
  if (pathname === '/help') return null;
  return (
    <a
      href="/help"
      title="User guide & help"
      style={{
        position: 'fixed', right: 18, bottom: 18, zIndex: 1000,
        background: '#0C2D48', color: '#fff', borderRadius: 999,
        padding: '10px 16px', fontWeight: 800, fontSize: 14, textDecoration: 'none',
        boxShadow: '0 6px 18px rgba(12,45,72,0.35)', fontFamily: 'Inter, system-ui, sans-serif'
      }}
    >
      ? Help
    </a>
  );
};

function App() {
  // Signs an open tab out once it has gone unused past the idle limit.
  useEffect(() => startIdleWatcher(), []);

  return (
    <Router>
      <HelpFab />
      <Suspense fallback={<RouteLoader />}>
        <Routes>
          <Route path="/" element={<RoleRedirect />} />
          <Route path="/home" element={<LandingPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/change-password" element={<ForceChangePasswordPage />} />
          <Route path="/api-docs" element={<ApiDocsPage />} />
          <Route path="/payment/return" element={<PaymentReturnPage />} />
          <Route path="/tracking/:trackingId" element={<PublicTrackingPage />} />
          {/* Courier labels printed before the fix point here */}
          <Route path="/track/:trackingId" element={<PublicTrackingPage />} />
          <Route path="/terms" element={<LegalPage />} />
          <Route path="/privacy" element={<LegalPage />} />
          <Route path="/admin" element={<RequireRole path="/admin" allow={['admin']}><PalmTrentAdmin /></RequireRole>} />
          <Route path="/shipper" element={<RequireRole path="/shipper" allow={['shipper']}><ShipperDashboard /></RequireRole>} />
          <Route path="/corp" element={<RequireRole path="/corp" allow={['corporate']}><CorporateDashboard /></RequireRole>} />
          <Route path="/fleet" element={<RequireRole path="/fleet" allow={['trailer_owner', 'rental_owner', 'transporter', 'driver']}><TrailerOwnerDashboard /></RequireRole>} />
          <Route path="/courier" element={<RequireRole path="/courier" allow={['clerk', 'admin']}><CourierConsole /></RequireRole>} />
          <Route path="/help" element={<HelpCenter />} />
          {/* Redirect any unknown routes to role home or landing page */}
          <Route path="*" element={<RoleRedirect />} />
        </Routes>
      </Suspense>
    </Router>
  );
}

export default App;
