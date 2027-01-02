// Transporter verification helpers shared by the navigator, the jobs screen,
// the profile and the verification screen. The server decides which documents
// are missing (user.verificationMissing); the app only reads that list.

export const isTransporterUser = (user) => (
  user?.userType === 'transporter' || (user?.roles || []).includes('transporter')
);

export const isVerificationApproved = (user) => Boolean(
  user?.isVerified ||
  user?.verification?.isVerified ||
  ['approved', 'verified'].includes(user?.verification?.status)
);

// Mandatory documents and licence details still missing, for transporters only
export const missingVerificationDocuments = (user) => (
  isTransporterUser(user) && Array.isArray(user?.verificationMissing) ? user.verificationMissing : []
);

// Not approved yet and still missing documents: send them to upload first
export const mustUploadVerificationDocuments = (user) => (
  missingVerificationDocuments(user).length > 0 && !isVerificationApproved(user)
);
