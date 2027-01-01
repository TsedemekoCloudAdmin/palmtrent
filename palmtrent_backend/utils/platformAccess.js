// Whether a user may act as a Palmtrent administrator.
//
// Platform Access (platformRole) decides it: Main Administrator and
// Administrator pass. An account whose Primary Role (userType) is admin also
// passes unless its Platform Access is Clerk. Checking userType === 'admin'
// alone refused administrators whose Primary Role was something else.
//
// Kept apart from middleware/auth so controllers can use it without loading
// (or, in tests, mocking) the authentication middleware.
const isPlatformAdministrator = (user) => {
  if (!user) return false;
  if (['main_admin', 'admin'].includes(user.platformRole)) return true;
  return user.userType === 'admin' && user.platformRole !== 'clerk';
};

module.exports = { isPlatformAdministrator };
