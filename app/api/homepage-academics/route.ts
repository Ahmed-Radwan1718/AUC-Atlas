import { NextRequest, NextResponse } from "next/server";
import { firestore } from "../../../server/firebase";
import { optionalSessionUser } from "../../../server/session";
import { cleanPlan } from "../../../server/semesterPlan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "private, no-store, max-age=0" };

// A single protected read for the two homepage academic widgets. The standalone
// academic and semester endpoints, including all write validation, are unchanged.
export async function GET(request: NextRequest) {
  const user = await optionalSessionUser(request);
  if (!user) return NextResponse.json({ error: "not-signed-in" }, { status: 401, headers });
  try {
    const tools = firestore().collection("users").doc(user.uid).collection("savedTools");
    const [degree, plan] = await Promise.allSettled([
      tools.doc("degree-progress").get(),
      tools.doc("semester-plan").get()
    ]);
    const degreeData = degree.status === "fulfilled" && degree.value.exists
      ? degree.value.data() || {} : null;
    const savedPlan = plan.status === "fulfilled" ? cleanPlan(plan.value.data()?.semesters) : null;
    // Distinguish a failed read from an intentionally empty or unsaved plan.
    // One widget can remain usable if the other widget's read fails.
    return NextResponse.json({
      degreeProgress: degreeData ? {
        major: degreeData.major || "",
        completedKeys: Array.isArray(degreeData.completedKeys) ? degreeData.completedKeys : []
      } : null,
      degreeProgressError: degree.status === "rejected",
      semesterPlan: plan.status === "fulfilled"
        ? { semesters: savedPlan || [], hasSavedPlan: savedPlan !== null }
        : null
    }, { headers });
  } catch {
    return NextResponse.json({ error: "Could not load homepage academics." }, { status: 500, headers });
  }
}
