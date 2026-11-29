import { courses } from "../data/courses";
import { SEMESTER_COURSE_LIMIT } from "../lib/semesterCredits";

type Semester = { name: string; courses: string[] };
const validCodes = new Set(courses.map(course => course.code));
const semesterNamePattern = /^(Spring|Summer|Fall|Winter) 20\d{2}$/;

// Shared validation for standalone plan reads/writes and the homepage read.
export function cleanPlan(value: unknown): Semester[] | null {
  if (!Array.isArray(value) || value.length > 16) return null;
  const names = new Set<string>();
  const plannedCodes = new Set<string>();
  const result: Semester[] = [];

  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const item = entry as Record<string, unknown>;
    const name = String(item.name ?? "").trim();
    if (!semesterNamePattern.test(name) || names.has(name)) return null;
    if (!Array.isArray(item.courses) || item.courses.length > SEMESTER_COURSE_LIMIT) return null;
    names.add(name);

    const selected: string[] = [];
    for (const value of item.courses) {
      if (typeof value !== "string") return null;
      const code = value.trim().toUpperCase().replace(/\s+/g, " ");
      if (!validCodes.has(code) || plannedCodes.has(code)) return null;
      plannedCodes.add(code);
      selected.push(code);
    }
    result.push({ name, courses: selected });
  }
  return result;
}
