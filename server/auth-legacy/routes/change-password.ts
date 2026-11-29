import type { LegacyRequest, LegacyReply } from "../legacyTypes";

const admin = require("../_lib/firebaseAdmin").default;

const {
  getSiteSessionUser,
  signInWithPassword,
  createSiteSessionForUid,
  requireSecurityPanelAccess
} = require("../_lib/securityHelpers");
const {
  consumeSecurityRateLimit,
  clearSecurityRateLimit
} = require("../_lib/securityRateLimits");

const PASSWORD_VERIFICATION_WINDOW_MS =
  15 * 60 * 1000;
const PASSWORD_VERIFICATION_MAX_ATTEMPTS =
  5;

function isStrongPassword(password: any) {
  return typeof password === "string" &&
    password.length >= 10 &&
    password.length <= 48 &&
    /[A-Z]/.test(password) &&
    /[a-z]/.test(password) &&
    /[0-9]/.test(password) &&
    /[^A-Za-z0-9\s]/.test(password);
}

export default async function handler(req: LegacyRequest, res: LegacyReply) {
  try {
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    const decodedUser = await getSiteSessionUser(req, {
      checkRevoked: true
    });

    await requireSecurityPanelAccess(req, decodedUser);

    const currentPassword = String((req.body || {}).currentPassword || "");
    const newPassword = String((req.body || {}).newPassword || "");
    const confirmPassword = String((req.body || {}).confirmPassword || "");

    if (!currentPassword || !newPassword || !confirmPassword) {
      return res.status(400).json({ error: "Please complete all password fields." });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).json({ error: "New passwords do not match." });
    }

    if (currentPassword === newPassword) {
      return res.status(400).json({ error: "New password must be different from your current password." });
    }

    if (!isStrongPassword(newPassword)) {
      return res.status(400).json({ error: "Password must be 10 to 48 characters and include uppercase, lowercase, special, and numeric characters." });
    }

    const userRecord = decodedUser.verifiedUserRecord ?? await admin.auth().getUser(decodedUser.uid);
    const email = userRecord.email || decodedUser.email || "";

    if (!email) {
      return res.status(400).json({ error: "No email address found on this account." });
    }

    await consumeSecurityRateLimit({
      scope: "change-password-account",
      identifier: decodedUser.uid,
      maxAttempts:
        PASSWORD_VERIFICATION_MAX_ATTEMPTS,
      windowMs:
        PASSWORD_VERIFICATION_WINDOW_MS,
      message:
        "Too many current-password attempts. Please try again later."
    });

    try {
      await signInWithPassword(
        email,
        currentPassword
      );
    } catch (error: any) {
      return res.status(401).json({
        error:
          "Current password is incorrect."
      });
    }

    await clearSecurityRateLimit(
      "change-password-account",
      decodedUser.uid
    );

    await admin.auth().updateUser(decodedUser.uid, {
      password: newPassword
    });

    await admin.firestore().collection("users").doc(decodedUser.uid).set({
      passwordLastChangedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });

    await admin.auth().revokeRefreshTokens(decodedUser.uid);
    await createSiteSessionForUid(decodedUser.uid, res);

    return res.status(200).json({
      success: true
    });
  } catch (error: any) {
    if (error.retryAfterSeconds) {
      res.setHeader(
        "Retry-After",
        String(error.retryAfterSeconds)
      );
    }

    return res.status(error.statusCode || 500).json({
      error: error.message || "Could not change password."
    });
  }
};
