import type { LegacyRequest, LegacyReply } from "../legacyTypes";

const admin = require("../_lib/firebaseAdmin").default;
const {
  createAdminError,
  ensureAdminUser,
  isAdminUid,
  getAdminAuthenticationRequirements,
  authenticateAdminPassword,
  verifyAdminAuthenticator,
  requireFreshAdminAccess
} = require("../_lib/adminHelpers");
const {
  deleteStoredCourseMaterial
} = require("../_lib/courseMaterialStorage");

function cleanString(value: any, maxLength: any) {
  return String(value || "").trim().replace(/\s+/g, " ").slice(0, maxLength);
}

function cleanMultiline(value: any, maxLength: any) {
  return String(value || "").trim().slice(0, maxLength);
}

function getRequestBody(req: any) {
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body || "{}");
    } catch (error: any) {
      return {};
    }
  }

  return req.body || {};
}

function getTimestampMillis(value: any) {
  if (!value) return 0;
  if (typeof value.toDate === "function") return value.toDate().getTime();
  if (typeof value.seconds === "number") return value.seconds * 1000;
  if (typeof value._seconds === "number") return value._seconds * 1000;

  const parsedDate = new Date(value);
  return Number.isNaN(parsedDate.getTime()) ? 0 : parsedDate.getTime();
}

function getTimestampIso(value: any) {
  const millis = getTimestampMillis(value);
  return millis ? new Date(millis).toISOString() : "";
}

function serializeReview(doc: any) {
  const data = doc.data() || {};

  return {
    id: doc.id,
    professorId: data.professorId || "",
    professorName: data.professorName || "",
    courseCode: data.courseCode || data.courseTaken || "",
    semesterTaken: data.semesterTaken || "",
    rating: Number(data.rating || 0),
    studentNote: data.studentNote || "",
    authorUid: data.authorUid || data.authorUserId || "",
    authorName: data.authorName || "AUC student",
    createdAt: getTimestampIso(data.createdAt || data.createdAtIso)
  };
}

function serializeMaterial(doc: any) {
  const data = doc.data() || {};

  return {
    id: doc.id,
    source: "firestore",
    courseCode: data.courseCode || "",
    courseTitle: data.courseTitle || "",
    professor: data.professor || "",
    semester: data.semester || "",
    materialType: data.materialType || data.type || data.category || "Material",
    title: data.title || data.fileName || "Course material",
    fileName: data.fileName || "",
    fileId: data.fileId || "",
    storageKey: data.storageKey || "",
    status: data.status || "pending",
    uploaderUid: data.uploaderUid || "",
    uploaderDisplayName: data.uploaderDisplayName || "AUC student",
    createdAt: getTimestampIso(data.createdAt || data.createdAtIso)
  };
}

function serializeReport(doc: any) {
  const data = doc.data() || {};
  const targetSnapshot =
    data.targetSnapshot &&
    typeof data.targetSnapshot === "object"
      ? data.targetSnapshot
      : {};

  return {
    id: doc.id,
    targetType: data.targetType || "",
    targetId: data.targetId || "",
    targetKey: data.targetKey || "",
    targetLabel: data.targetLabel || "",
    targetOwnerUid: data.targetOwnerUid || "",
    reason: data.reason || "",
    reporterUid: data.reporterUid || "",
    reporterEmail: data.reporterEmail || "",
    status: data.status || "open",
    createdAt: getTimestampIso(data.createdAt || data.createdAtIso),
    targetSnapshot: {
      professorName: targetSnapshot.professorName || "",
      courseCode: targetSnapshot.courseCode || "",
      semesterTaken: targetSnapshot.semesterTaken || "",
      rating: Number(targetSnapshot.rating || 0),
      studentNote: targetSnapshot.studentNote || "",
      authorUid: targetSnapshot.authorUid || "",
      authorName: targetSnapshot.authorName || "",
      title: targetSnapshot.title || "",
      fileName: targetSnapshot.fileName || "",
      professor: targetSnapshot.professor || "",
      semester: targetSnapshot.semester || "",
      materialType: targetSnapshot.materialType || "",
      uploaderUid: targetSnapshot.uploaderUid || "",
      uploaderDisplayName: targetSnapshot.uploaderDisplayName || "",
      fileId: targetSnapshot.fileId || ""
    }
  };
}

function serializeAudit(doc: any) {
  const data = doc.data() || {};

  return {
    id: doc.id,
    action: data.action || "admin_action",
    targetType: data.targetType || "",
    targetId: data.targetId || "",
    targetLabel: data.targetLabel || "",
    reason: data.reason || "",
    actorUid: data.actorUid || "",
    actorEmail: data.actorEmail || "",
    createdAt: getTimestampIso(data.createdAt || data.createdAtIso)
  };
}

async function writeAuditLog(actor: any, details: any) {
  const data = details || {};
  const createdAtIso = new Date().toISOString();

  await admin.firestore().collection("adminAuditLogs").add({
    action: cleanString(data.action, 80),
    targetType: cleanString(data.targetType, 80),
    targetId: cleanString(data.targetId, 180),
    targetLabel: cleanString(data.targetLabel, 240),
    reason: cleanMultiline(data.reason, 500),
    actorUid: actor.uid,
    actorEmail: actor.email,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    createdAtIso
  });
}

async function revokeStoredSessions(uid: any, reason: any) {
  const sessionsSnapshot = await admin.firestore()
    .collection("users")
    .doc(uid)
    .collection("sessions")
    .limit(400)
    .get();

  if (sessionsSnapshot.empty) {
    return;
  }

  const batch = admin.firestore().batch();

  sessionsSnapshot.forEach(function (sessionDoc: any) {
    batch.set(sessionDoc.ref, {
      revokedAt: admin.firestore.FieldValue.serverTimestamp(),
      revokedReason: reason || "admin_action"
    }, { merge: true });
  });

  await batch.commit();
}

// Read only fields the dashboard serializers use. Field masks reduce
// Firestore response bytes without changing document counts or search results.
const dashboardProfileFields = [
  "email", "fullName", "displayName", "photoURL", "major", "aucId", "aucIdLookupKey",
  "moderation.reason", "moderation.updatedAt", "moderation.updatedAtIso"
];
const dashboardReviewFields = [
  "professorId", "professorName", "courseCode", "courseTaken", "semesterTaken",
  "rating", "studentNote", "authorUid", "authorUserId", "authorName", "createdAt", "createdAtIso"
];
const dashboardMaterialFields = [
  "courseCode", "courseTitle", "professor", "semester", "materialType", "type", "category",
  "title", "fileName", "fileId", "storageKey", "status", "uploaderUid",
  "uploaderDisplayName", "createdAt", "createdAtIso"
];
const dashboardReportFields = [
  "targetType", "targetId", "targetKey", "targetLabel", "targetOwnerUid", "reason",
  "reporterUid", "reporterEmail", "status", "createdAt", "createdAtIso", "targetSnapshot"
];

async function listAllUsers(actor: any) {
  const userRecords: any[] = [];
  let pageToken: string | undefined;

  do {
    const page: any = await admin
      .auth()
      .listUsers(1000, pageToken);

    userRecords.push.apply(
      userRecords,
      page.users || []
    );
    pageToken = page.pageToken;
  } while (pageToken);

  const configuredAdminUids = new Set(
    String(process.env.ADMIN_UIDS || "")
      .split(/[\s,]+/)
      .map(function (uid: any) {
        return uid.trim();
      })
      .filter(Boolean)
  );
  const db = admin.firestore();
  const users: any[] = [];

  // One batchGet per 100 accounts instead of one separate profile RPC
  // per account. Match snapshots by ID rather than relying on result order.
  const profileCollection = db.collection("users");
  for (let index = 0; index < userRecords.length; index += 100) {
    const batch = userRecords.slice(index, index + 100);
    const snapshots = await db.getAll(
      ...batch.map((record: any) => profileCollection.doc(record.uid)),
      { fieldMask: dashboardProfileFields }
    );
    const byUid = new Map<string, any>(snapshots.map((doc: any) => [doc.id, doc]));
    const userBatch = batch.map(function (userRecord: any) {
          const userDoc = byUid.get(userRecord.uid);
          const userData = userDoc?.exists
            ? userDoc.data() || {}
            : {};
          const moderation =
            userData.moderation &&
            typeof userData.moderation ===
              "object"
              ? userData.moderation
              : {};

          return {
            uid: userRecord.uid,
            email:
              userRecord.email ||
              userData.email ||
              "",
            displayName:
              userData.fullName ||
              userData.displayName ||
              userRecord.displayName ||
              "AUC student",
            photoURL:
              userData.photoURL ||
              userRecord.photoURL ||
              "",
            major: userData.major || "",
            aucId:
              userData.aucId ||
              userData.aucIdLookupKey ||
              "",
            disabled:
              Boolean(userRecord.disabled),
            emailVerified:
              Boolean(
                userRecord.emailVerified
              ),
            isAdmin:
              userRecord.uid === actor.uid ||
              configuredAdminUids.has(
                userRecord.uid
              ) ||
              Boolean(
                userRecord.customClaims &&
                userRecord.customClaims
                  .admin === true
              ),
            activeSessionRecords: null,
            banReason:
              moderation.reason || "",
            banUpdatedAt:
              getTimestampIso(
                moderation.updatedAt ||
                moderation.updatedAtIso
              ),
            createdAt:
              userRecord.metadata &&
              userRecord.metadata.creationTime
                ? new Date(
                    userRecord.metadata
                      .creationTime
                  ).toISOString()
                : "",
            lastSignInAt:
              userRecord.metadata &&
              userRecord.metadata
                .lastSignInTime
                ? new Date(
                    userRecord.metadata
                      .lastSignInTime
                  ).toISOString()
                : ""
          };
        });

    users.push.apply(users, userBatch);
  }

  users.sort(function (a: any, b: any) {
    return (
      getTimestampMillis(b.createdAt) -
      getTimestampMillis(a.createdAt)
    );
  });

  return users;
}

async function getDashboardData(actor: any, section: string) {
  const db = admin.firestore();
  const base = {
    success: true,
    admin: { uid: actor.uid, email: actor.email, displayName: actor.displayName }
  };

  // Only the selected panel is read. The counts do not download the collections.
  if (section === "users") {
    const [users, reviewCount, materialCount, rejectedCount] = await Promise.all([
      listAllUsers(actor),
      db.collection("professorReviews").count().get(),
      db.collection("courseMaterials").count().get(),
      db.collection("courseMaterials").where("status", "==", "rejected").count().get()
    ]);
    return {
      ...base,
      stats: {
        users: users.length,
        reviews: Number(reviewCount.data().count || 0),
        // Keep pending and legacy documents without status, just as before.
        materials: Math.max(0, Number(materialCount.data().count || 0) -
          Number(rejectedCount.data().count || 0)),
        bannedUsers: users.filter((user: any) => user.disabled).length
      },
      users
    };
  }

  if (section === "reports") {
    const snapshot = await db.collection("contentReports")
      .where("status", "==", "open").limit(25).select(...dashboardReportFields).get();
    const reports = snapshot.docs.map(serializeReport);
    reports.sort((a: any, b: any) =>
      getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
    return { ...base, reports };
  }

  if (section === "reviews") {
    const snapshot = await db.collection("professorReviews").select(...dashboardReviewFields).get();
    const reviews = snapshot.docs.map(serializeReview);
    reviews.sort((a: any, b: any) =>
      getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
    return { ...base, reviews, stats: { reviews: reviews.length } };
  }

  if (section === "materials") {
    const snapshot = await db.collection("courseMaterials").select(...dashboardMaterialFields).get();
    const materials = snapshot.docs.map(serializeMaterial)
      .filter((material: any) => material.status !== "rejected");
    materials.sort((a: any, b: any) =>
      getTimestampMillis(b.createdAt) - getTimestampMillis(a.createdAt));
    return { ...base, materials, stats: { materials: materials.length } };
  }

  throw createAdminError("Unknown administrator dashboard section.", 400);
}

async function lookupUser(uid: any) {
  const safeUid = cleanString(uid, 160);

  if (!safeUid) {
    throw createAdminError("Enter a Firebase UID.", 400);
  }

  let userRecord;

  try {
    userRecord = await admin.auth().getUser(safeUid);
  } catch (error: any) {
    if (error && error.code === "auth/user-not-found") {
      throw createAdminError("No Firebase user was found with that UID.", 404);
    }

    throw error;
  }

  const db = admin.firestore();
  const userRef = db.collection("users").doc(safeUid);
  const [userDoc, sessionsCount] = await Promise.all([
    userRef.get(),
    userRef.collection("sessions").count().get()
  ]);
  const userData = userDoc.exists ? userDoc.data() || {} : {};
  const moderation = userData.moderation && typeof userData.moderation === "object"
    ? userData.moderation
    : {};

  return {
    uid: userRecord.uid,
    email: userRecord.email || userData.email || "",
    displayName: userData.fullName || userRecord.displayName || "AUC student",
    photoURL: userData.photoURL || userRecord.photoURL || "",
    disabled: Boolean(userRecord.disabled),
    emailVerified: Boolean(userRecord.emailVerified),
    isAdmin: await isAdminUid(safeUid, userRecord),
    activeSessionRecords: Number(sessionsCount.data().count || 0),
    banReason: moderation.reason || "",
    banUpdatedAt: getTimestampIso(moderation.updatedAt),
    createdAt: userRecord.metadata && userRecord.metadata.creationTime
      ? new Date(userRecord.metadata.creationTime).toISOString()
      : "",
    lastSignInAt: userRecord.metadata && userRecord.metadata.lastSignInTime
      ? new Date(userRecord.metadata.lastSignInTime).toISOString()
      : ""
  };
}

async function resolveOpenReportsForTarget(
  actor: any,
  targetType: any,
  targetId: any,
  resolution: any
) {
  const safeTargetType = cleanString(
    targetType,
    20
  );
  const safeTargetId = cleanString(
    targetId,
    180
  );

  if (!safeTargetType || !safeTargetId) {
    return 0;
  }

  const db = admin.firestore();
  const targetKey =
    safeTargetType +
    ":" +
    safeTargetId;
  const reportsSnapshot = await db
    .collection("contentReports")
    .where("targetKey", "==", targetKey)
    .limit(500)
    .get();

  if (reportsSnapshot.empty) {
    return 0;
  }

  const batch = db.batch();
  const resolvedAtIso =
    new Date().toISOString();
  let resolvedCount = 0;

  reportsSnapshot.forEach(
    function (reportDoc: any) {
      const reportData =
        reportDoc.data() || {};

      if (reportData.status !== "open") {
        return;
      }

      resolvedCount += 1;

      batch.set(
        reportDoc.ref,
        {
          status: "resolved",
          resolution: cleanString(
            resolution,
            80
          ),
          resolvedAt:
            admin.firestore.FieldValue
              .serverTimestamp(),
          resolvedAtIso,
          resolvedByAdminUid:
            actor.uid,
          resolvedByAdminEmail:
            actor.email,
          updatedAt:
            admin.firestore.FieldValue
              .serverTimestamp(),
          updatedAtIso:
            resolvedAtIso
        },
        {
          merge: true
        }
      );
    }
  );

  if (!resolvedCount) {
    return 0;
  }

  await batch.commit();

  return resolvedCount;
}

async function handleDeleteReview(actor: any, body: any) {
  const reviewId = cleanString(body.reviewId, 160);
  const reason = cleanMultiline(body.reason, 500);

  if (!reviewId || !/^[A-Za-z0-9_-]+$/.test(reviewId)) {
    throw createAdminError("Review not found.", 400);
  }

  const reviewRef = admin.firestore().collection("professorReviews").doc(reviewId);
  let reviewData: any = {};
  await admin.firestore().runTransaction(async (tx: any) => {
    const reviewDoc = await tx.get(reviewRef);
    if (!reviewDoc.exists) throw createAdminError("Review not found.", 404);
    reviewData = reviewDoc.data() || {};
    await require("../../professorRatingSummaries").updateRatingSummaryInTransaction(tx,[
      {before:reviewData,after:null}
    ]);
    tx.delete(reviewRef);
  });
  require("../../professorRatingSummaries").invalidateProfessorRatingCache();
  await writeAuditLog(actor, {
    action: "delete_review",
    targetType: "review",
    targetId: reviewId,
    targetLabel: cleanString(
      (reviewData.professorName || "Professor") + " · " +
      (reviewData.courseCode || reviewData.courseTaken || "Course"),
      240
    ),
    reason
  });

  await resolveOpenReportsForTarget(
    actor,
    "review",
    reviewId,
    "content_removed"
  );

  return { success: true };
}

async function handleApproveMaterial(actor: any, body: any) {
  const materialId = cleanString(
    body.materialId,
    180
  );

  if (
    !materialId ||
    !/^[A-Za-z0-9_-]{6,180}$/.test(
      materialId
    )
  ) {
    throw createAdminError(
      "Course material not found.",
      400
    );
  }

  const materialRef = admin.firestore()
    .collection("courseMaterials")
    .doc(materialId);
  const materialDoc =
    await materialRef.get();

  if (!materialDoc.exists) {
    throw createAdminError(
      "Course material not found.",
      404
    );
  }

  const materialData =
    materialDoc.data() || {};
  const status =
    cleanString(
      materialData.status || "pending",
      40
    ).toLowerCase() || "pending";
  const fileId = cleanString(
    materialData.fileId,
    160
  );

  if (status === "approved") {
    return { success: true };
  }

  if (
    status !== "pending" ||
    !/^[A-Za-z0-9_-]{6,160}$/.test(
      fileId
    )
  ) {
    throw createAdminError(
      "Only valid pending materials can be approved.",
      409
    );
  }

  const approvedAtIso =
    new Date().toISOString();

  await materialRef.set({
    status: "approved",
    approvedAt:
      admin.firestore.FieldValue.serverTimestamp(),
    approvedAtIso,
    approvedByAdminUid: actor.uid,
    approvedByAdminEmail: actor.email
  }, { merge: true });
  const { MATERIAL_SEARCH_TAG, invalidateSharedRead } = require("../../sharedReadCache");
  invalidateSharedRead(MATERIAL_SEARCH_TAG);
  await require("../../materialDiscovery").refreshMaterialDiscovery(materialId, materialData.uploadGroupId);

  await writeAuditLog(actor, {
    action: "approve_material",
    targetType: "course_material",
    targetId: materialId,
    targetLabel: cleanString(
      materialData.title ||
        materialData.fileName ||
        "Course material",
      240
    ),
    reason: ""
  });

  return { success: true };
}

async function handleDeleteMaterial(actor: any, body: any) {
  const materialId = cleanString(body.materialId, 180);
  const reason = cleanMultiline(body.reason, 500);

  if (!materialId) {
    throw createAdminError("Course material not found.", 400);
  }

  const materialRef = admin.firestore().collection("courseMaterials").doc(materialId);
  const materialDoc = await materialRef.get();

  if (!materialDoc.exists) {
    throw createAdminError("Course material not found.", 404);
  }

  const materialData = materialDoc.data() || {};
  await deleteStoredCourseMaterial(
    materialData
  ).catch(function () {});

  const deletedAtIso = new Date().toISOString();
  await materialRef.set({
    status: "rejected",
    deletedAt: admin.firestore.FieldValue.serverTimestamp(),
    deletedAtIso,
    deletedByAdminUid: actor.uid,
    adminDeletionReason: reason
  }, { merge: true });
  const { MATERIAL_SEARCH_TAG, invalidateSharedRead } = require("../../sharedReadCache");
  invalidateSharedRead(MATERIAL_SEARCH_TAG);
  await require("../../materialDiscovery").refreshMaterialDiscovery(materialId, materialData.uploadGroupId);

  await writeAuditLog(actor, {
    action: "delete_material",
    targetType: "course_material",
    targetId: materialId,
    targetLabel: cleanString(materialData.title || materialData.fileName || "Course material", 240),
    reason
  });

  await resolveOpenReportsForTarget(
    actor,
    "material",
    materialId,
    "content_removed"
  );

  return { success: true };
}

async function handleDismissReport(
  actor: any,
  body: any
) {
  const reportId = cleanString(
    body.reportId,
    80
  );
  const reason = cleanMultiline(
    body.reason,
    500
  );

  if (
    !/^[a-f0-9]{64}$/i.test(
      reportId
    )
  ) {
    throw createAdminError(
      "Content report not found.",
      400
    );
  }

  const reportRef = admin
    .firestore()
    .collection("contentReports")
    .doc(reportId);
  const reportDoc =
    await reportRef.get();

  if (!reportDoc.exists) {
    throw createAdminError(
      "Content report not found.",
      404
    );
  }

  const reportData =
    reportDoc.data() || {};
  const targetType = cleanString(
    reportData.targetType,
    20
  );
  const targetId = cleanString(
    reportData.targetId,
    180
  );

  await resolveOpenReportsForTarget(
    actor,
    targetType,
    targetId,
    "dismissed"
  );

  await writeAuditLog(actor, {
    action: "dismiss_content_report",
    targetType: "content_report",
    targetId: reportId,
    targetLabel: cleanString(
      reportData.targetLabel ||
        targetType +
          " " +
          targetId,
      240
    ),
    reason
  });

  return {
    success: true
  };
}

async function handleSetUserBan(actor: any, body: any) {
  const uid = cleanString(body.uid, 160);
  const banned = body.banned === true;
  const reason = cleanMultiline(body.reason, 500);

  if (!uid) {
    throw createAdminError("Enter a Firebase UID.", 400);
  }

  if (uid === actor.uid) {
    throw createAdminError("You cannot ban your own administrator account.", 400);
  }

  if (await isAdminUid(uid)) {
    throw createAdminError("Administrator accounts cannot be banned here.", 403);
  }

  let userRecord;

  try {
    userRecord = await admin.auth().getUser(uid);
  } catch (error: any) {
    if (error && error.code === "auth/user-not-found") {
      throw createAdminError("No Firebase user was found with that UID.", 404);
    }

    throw error;
  }

  await admin.auth().updateUser(uid, {
    disabled: banned
  });

  if (banned) {
    await Promise.all([
      admin.auth().revokeRefreshTokens(uid),
      revokeStoredSessions(uid, "admin_ban")
    ]);
  }

  const updatedAtIso = new Date().toISOString();
  await admin.firestore().collection("users").doc(uid).set({
    moderation: {
      banned,
      reason: banned ? reason : "",
      updatedByUid: actor.uid,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAtIso
    }
  }, { merge: true });

  await writeAuditLog(actor, {
    action: banned ? "ban_user" : "unban_user",
    targetType: "user",
    targetId: uid,
    targetLabel: userRecord.email || userRecord.displayName || uid,
    reason
  });

  return {
    success: true,
    user: await lookupUser(uid)
  };
}

async function handleRevokeUserSessions(actor: any, body: any) {
  const uid = cleanString(body.uid, 160);
  const reason = cleanMultiline(body.reason, 500);

  if (!uid) {
    throw createAdminError("Enter a Firebase UID.", 400);
  }

  if (uid === actor.uid || await isAdminUid(uid)) {
    throw createAdminError("Administrator sessions cannot be revoked here.", 403);
  }

  let userRecord;

  try {
    userRecord = await admin.auth().getUser(uid);
  } catch (error: any) {
    if (error && error.code === "auth/user-not-found") {
      throw createAdminError("No Firebase user was found with that UID.", 404);
    }

    throw error;
  }

  await Promise.all([
    admin.auth().revokeRefreshTokens(uid),
    revokeStoredSessions(uid, "admin_revoke_sessions")
  ]);

  await writeAuditLog(actor, {
    action: "revoke_user_sessions",
    targetType: "user",
    targetId: uid,
    targetLabel: userRecord.email || userRecord.displayName || uid,
    reason
  });

  return {
    success: true,
    user: await lookupUser(uid)
  };
}

export default async function handler(req: LegacyRequest, res: LegacyReply) {
  try {
    res.setHeader(
      "Cache-Control",
      "no-store"
    );

    if (
      req.method !== "GET" &&
      req.method !== "POST"
    ) {
      res.setHeader(
        "Allow",
        "GET, POST"
      );

      return res.status(405).json({
        error: "Method not allowed"
      });
    }

    const actor =
      await ensureAdminUser(req);
    const body =
      req.method === "POST"
        ? getRequestBody(req)
        : {};
    const action = cleanString(
      body.action,
      80
    );

    if (
      req.method === "POST" &&
      action ===
        "getAuthenticationRequirements"
    ) {
      return res.status(200).json(
        Object.assign(
          {
            success: true
          },
          await getAdminAuthenticationRequirements(
            actor
          )
        )
      );
    }

    if (
      req.method === "POST" &&
      action ===
        "authenticateAdminPassword"
    ) {
      return res.status(200).json(
        await authenticateAdminPassword(
          actor,
          body.password
        )
      );
    }

    if (
      req.method === "POST" &&
      action ===
        "verifyAdminAuthenticator"
    ) {
      return res.status(200).json(
        await verifyAdminAuthenticator(
          actor,
          body.adminChallengeToken,
          body.authenticatorCode
        )
      );
    }

    await requireFreshAdminAccess(
      req,
      actor
    );

    if (req.method === "GET") {
      return res.status(200).json(
        await getDashboardData(actor,
          typeof req.query?.section === "string" ? req.query.section : "users")
      );
    }

    let result;

    if (action === "lookupUser") {
      result = {
        success: true,
        user: await lookupUser(body.uid)
      };
    } else if (
      action === "setUserBan"
    ) {
      result =
        await handleSetUserBan(
          actor,
          body
        );
    } else if (
      action === "revokeUserSessions"
    ) {
      result =
        await handleRevokeUserSessions(
          actor,
          body
        );
    } else if (
      action === "deleteReview"
    ) {
      result =
        await handleDeleteReview(
          actor,
          body
        );
    } else if (
      action === "approveMaterial"
    ) {
      result =
        await handleApproveMaterial(
          actor,
          body
        );
    } else if (
      action === "deleteMaterial"
    ) {
      result =
        await handleDeleteMaterial(
          actor,
          body
        );
    } else if (
      action === "dismissReport"
    ) {
      result =
        await handleDismissReport(
          actor,
          body
        );
    } else {
      throw createAdminError(
        "Unknown administrator action.",
        400
      );
    }

    return res
      .status(200)
      .json(result);
  } catch (error: any) {
    res.setHeader(
      "Cache-Control",
      "no-store"
    );

    if (error.retryAfterSeconds) {
      res.setHeader(
        "Retry-After",
        String(
          error.retryAfterSeconds
        )
      );
    }

    return res
      .status(
        error.statusCode || 500
      )
      .json({
        error:
          error.message ||
          "Could not complete the administrator action.",
        code: error.code || "",
        requiresTwoFactor: Boolean(
          error.requiresTwoFactor
        )
      });
  }
};
