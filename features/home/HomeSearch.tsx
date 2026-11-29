"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { courses } from "../../data/courses";
import { professors } from "../../data/professors";
import { useSearchResultMotion } from "../../lib/useSearchResultMotion";
import { loadSearchReviewCounts, searchProfessorReviewCount, SEARCH_REVIEW_SESSION_ENDED, type SearchReviewCounts } from "./searchReviewCounts";

type SearchResult = {
  type: "Professor" | "Course" | "Material";
  title: string;
  meta: string;
  href: string;
  score: number;
  professorId?: string;
  photo?: string;
};
type Material = {
  title?: string; courseCode?: string; materialType?: string;
  professor?: string; semester?: string; score?: number;
};
type MaterialState = { loading: boolean; locked: boolean; materials: Material[] };

export type SearchScope = "all" | "materials" | "professors" | "catalog";

function normalize(value: unknown): string {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}
function slug(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}
function professorHref(id: string): string {
  return id ? "/professors/" + encodeURIComponent(slug(id)) : "/professors";
}
function courseHref(code: string, hash = ""): string {
  return code ? "/courses/" + encodeURIComponent(slug(code)) + hash : "/courses";
}
function getMatchScore(query: string, primary: string, values: unknown[]): number {
  const q = normalize(query);
  const terms = q.split(/\s+/).filter(Boolean);
  const normalizedPrimary = normalize(primary);
  const normalizedValues = values.map(normalize);
  const text = normalizedValues.join(" ");
  if (!terms.length || !terms.every(term => text.includes(term))) return -1;
  let score = normalizedPrimary === q ? 500 : normalizedPrimary.startsWith(q) ? 300 : normalizedPrimary.includes(q) ? 180 : 0;
  normalizedValues.forEach((value, index) => {
    if (value === q) score += index === 0 ? 180 : 90;
    else if (value.startsWith(q)) score += index === 0 ? 110 : 55;
    else if (value.includes(q)) score += index === 0 ? 70 : 30;
  });
  return score + Math.max(0, 50 - normalizedPrimary.length);
}
function SearchResultLink({
  result, index, activeIndex, onHover, onNavigate, reviewCounts
}: {
  result: SearchResult; index: number; activeIndex: number;
  onHover: (index: number) => void; onNavigate: () => void;
  reviewCounts: SearchReviewCounts;
}) {
  const reviews = result.professorId ? searchProfessorReviewCount(reviewCounts, result.professorId) : null;
  const failed = reviewCounts.status === "error";
  const meta = result.professorId
    ? [reviews === "locked" ? "Sign in to see reviews" : failed ? "Reviews unavailable" : reviews === null
      ? "Loading reviews..." : reviews + " " + (reviews === 1 ? "review" : "reviews")].filter(Boolean).join(" · ")
    : result.meta;
  return (
    <a href={result.href} data-search-motion-key={result.type + result.href + result.title} className={`atlas-search-result ${result.type === "Professor" ? "atlas-search-result--professor" : ""} ${activeIndex === index ? "is-active" : ""}`}
      onMouseEnter={() => onHover(index)} onClick={onNavigate}>
      {result.type === "Professor" ? (
        <img
          className="atlas-search-result-avatar"
          src={result.photo || "/user.png"}
          alt=""
          loading="lazy"
          decoding="async"
          onError={event => {
            const image = event.currentTarget;
            if (!image.src.endsWith("/user.png")) image.src = "/user.png";
          }}
        />
      ) : <span className="atlas-search-result-type">{result.type}</span>}
      <span className="atlas-search-result-copy"><strong>{result.title}</strong><small>{meta}</small></span>
    </a>
  );
}

export default function HomeSearch({ scope = "all" }: { scope?: SearchScope }) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [text, setText] = useState("");
  const [searchRevision, setSearchRevision] = useState(0);
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [materialState, setMaterialState] = useState<MaterialState>({ loading: false, locked: false, materials: [] });
  const [reviewCounts, setReviewCounts] = useState<SearchReviewCounts>({ status: "loading" });
  const query = text.trim();

  const groupedResults = useMemo(() => {
    if (query.length < 2) return [[], [], []] as SearchResult[][];
    const professorResults: SearchResult[] = professors.map(professor => {
      const id = professor.id || "";
      // On /homepagenew, only professor names should produce professor results.
      // Preserve the original homepage's broader matching behavior.
      const professorSearchFields = scope === "catalog"
        ? [professor.name]
        : [professor.name, professor.id, professor.course];
      const score = getMatchScore(query, professor.name, professorSearchFields);
      return { type: "Professor" as const, title: professor.name, professorId: id,
        photo: professor.image && (/^https?:\/\//.test(professor.image) || professor.image.startsWith("/"))
          ? professor.image : "/" + (professor.image || "user.png"),
        meta: "", href: professorHref(id), score };
    }).filter(item => item.score >= 0)
      .sort((a,b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, 12);
    const courseResults: SearchResult[] = courses.map(course => {
      const score = getMatchScore(query, course.code, [
        course.code, course.title, course.subject, course.department, course.level
      ]);
      return { type: "Course" as const, title: course.code + " — " + course.title,
        meta: course.department + " · " + course.level, href: courseHref(course.code), score };
    }).filter(item => item.score >= 0)
      .sort((a,b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, 12);
    const materials: SearchResult[] = materialState.materials.map(material => ({
      type: "Material" as const, title: material.title || "Course material",
      meta: [material.courseCode, material.materialType, material.professor, material.semester].filter(Boolean).join(" · "),
      href: courseHref(material.courseCode || "", "#course-materials-access"),
      score: Number(material.score || 0)
    }));
    return [professorResults, courseResults, materials];
  }, [query, materialState.materials, scope]);
  // "catalog" searches only professors and courses on /homepagenew.
  // Other scopes retain their original search behavior.
  const searchesMaterials = scope === "all" || scope === "materials";
  const filteredResults = useMemo(() => groupedResults.map((items, index) =>
    scope === "all" ||
    (scope === "professors" && index === 0) ||
    (scope === "materials" && index !== 0) ||
    (scope === "catalog" && index !== 2)
      ? items : []
  ), [groupedResults, scope]);
  const allResults = filteredResults.flat();
  const materialLoading = searchesMaterials && materialState.loading;
  const materialsLocked = searchesMaterials && materialState.locked;
  const noMatches = scope === "professors"
    ? "No matching professors. Try a different name."
    : scope === "materials"
      ? "No matching courses or materials. Try a course code or title."
      : scope === "catalog"
        ? "No matches found. Try a professor name, course code, or course title."
        : "No matches found. Try a professor name, course code, course title, or material title.";
  const status = !allResults.length && materialLoading ? "Searching course materials..."
    : !allResults.length && materialsLocked
      ? "No matching courses. Sign in with a verified AUC email to search uploaded files."
    : !allResults.length ? noMatches
    : materialLoading ? "Searching course materials..."
    : materialsLocked ? "Sign in with a verified AUC email to include uploaded files." : "";
  const isLoading = open && materialLoading && query.length >= 2;
  const visible = open && !dismissed && query.length >= 2;
  const resultSignature = JSON.stringify([allResults.map(item => item.type + item.href + item.title), status]);
  useSearchResultMotion(resultsRef, resultSignature, visible, true);

  // Fetch once when a visible search first contains professors. Changing
  // matching names does not trigger more requests while the search stays open.
  // Keep review data in component memory only, never in persistent storage.
  const needsReviewCounts = visible && filteredResults[0].length > 0;
  useEffect(() => {
    if (!needsReviewCounts) {
      setReviewCounts({ status: "loading" });
      return;
    }
    let live = true;
    let controller: AbortController | undefined;
    function clear(status: "loading" | "locked" = "loading") {
      controller?.abort();
      setReviewCounts({ status });
    }
    function refresh() {
      clear();
      if (document.visibilityState === "hidden") return;
      const request = new AbortController();
      controller = request;
      void loadSearchReviewCounts(request.signal).then(result => {
        if (live && !request.signal.aborted) setReviewCounts(result);
      });
    }
    function onVisibility() {
      if (document.visibilityState === "hidden") clear();
      else refresh();
    }
    function onStorage(event: StorageEvent) {
      if (event.key === null || event.key === "auc-atlas-signed-in" || event.key === "aucAtlasSignedIn") refresh();
    }
    function onSessionEnded() { clear("locked"); }
    function onPageHide() { clear(); }
    function onPageShow(event: PageTransitionEvent) { if (event.persisted) refresh(); }
    refresh();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("storage", onStorage);
    window.addEventListener(SEARCH_REVIEW_SESSION_ENDED, onSessionEnded);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      live = false;
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SEARCH_REVIEW_SESSION_ENDED, onSessionEnded);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [needsReviewCounts]);

  useEffect(() => {
    if (query.length < 2 || !searchesMaterials) return;
    let cancelled = false;
    const controller = new AbortController();
    const timeout = window.setTimeout(async () => {
      try {
        const response = await fetch("/api/search-materials?q=" + encodeURIComponent(query), {
          credentials: "same-origin", cache: "no-store", signal: controller.signal, headers: { Accept: "application/json" }
        });
        const data = await response.json().catch(() => ({}));
        if (!cancelled) setMaterialState({
          loading: false, locked: Boolean(data.materialsLocked),
          materials: response.ok && Array.isArray(data.materials) ? data.materials : []
        });
      } catch {
        if (!cancelled) setMaterialState({ loading: false, locked: false, materials: [] });
      }
    }, 650);
    return () => { cancelled = true; controller.abort(); window.clearTimeout(timeout); };
  }, [query, searchRevision, searchesMaterials]);

  useEffect(() => { setActiveIndex(-1); }, [scope]);

  useEffect(() => {
    function onOutsideClick(event: MouseEvent) {
      if (formRef.current && !formRef.current.contains(event.target as Node)) {
        setOpen(false); setDismissed(true); setActiveIndex(-1);
      }
    }
    document.addEventListener("click", onOutsideClick);
    return () => document.removeEventListener("click", onOutsideClick);
  }, []);

  useEffect(() => {
    if (activeIndex >= 0) {
      resultsRef.current?.querySelectorAll(".atlas-search-result")[activeIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [activeIndex]);

  function handleInput(value: string) {
    setText(value);
    setDismissed(false);
    setOpen(value.trim().length >= 2);
    setActiveIndex(-1);
    setMaterialState({ loading: searchesMaterials && value.trim().length >= 2, locked: false, materials: [] });
  }
  function submit(event: React.FormEvent) {
    event.preventDefault();
    if (query.length < 2) { inputRef.current?.focus(); return; }
    if (activeIndex >= 0 && allResults[activeIndex]) {
      router.push(allResults[activeIndex].href);
      return;
    }
    setOpen(true); setDismissed(false);
    setActiveIndex(-1);
    setMaterialState({ loading: searchesMaterials, locked: false, materials: [] });
    setSearchRevision(previous => previous + 1);
  }
  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (!visible || !allResults.length) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex(i => (i + 1 + allResults.length) % allResults.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex(i => (i <= 0 ? allResults.length - 1 : i - 1));
    } else if (event.key === "Enter" && activeIndex >= 0) {
      event.preventDefault();
      router.push(allResults[activeIndex].href);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false); setDismissed(true); setActiveIndex(-1);
    }
  }
  let rowIndex = -1;
  const placeholder = scope === "professors" ? "Search a professor"
    : scope === "materials" ? "Search a course, topic, or file"
    : scope === "catalog" ? "Search courses or professors"
    : "Search a course, material, or professor";
  return (
    <form className={`atlas-search ${isLoading ? "is-searching" : ""}`}
      id="atlas-search-form" role="search" autoComplete="off" noValidate ref={formRef} onSubmit={submit}>
      <input id="atlas-search-input" name="q" type="search" ref={inputRef}
        placeholder={placeholder} aria-label={placeholder}
        aria-controls="atlas-search-results" aria-expanded={visible}
        aria-autocomplete="list" autoComplete="off" spellCheck={false}
        value={text} onChange={event => handleInput(event.target.value)}
        onFocus={() => { setDismissed(false); if (query.length >= 2) setOpen(true); }}
        onKeyDown={onKeyDown}/>
      <button type="submit">Search</button>
      <div className="atlas-search-results" id="atlas-search-results" aria-label="Search results"
        hidden={!visible} ref={resultsRef} data-search-motion="true">
        <div id="atlas-search-results-list">
          {(["Professors", "Courses", "Course materials"] as const).map((label, sectionIndex) => {
            const items = filteredResults[sectionIndex];
            if (!items.length) return null;
            return <section className="atlas-search-result-section" key={label}>
              <h2 data-search-motion-key={"section:" + label}>{label}<span>{items.length}</span></h2>
              {items.map((item) => {
                rowIndex += 1;
                return <SearchResultLink key={item.type + item.href + item.title}
                  result={item} index={rowIndex} activeIndex={activeIndex}
                  reviewCounts={needsReviewCounts ? reviewCounts : { status: "loading" }}
                  onHover={setActiveIndex} onNavigate={() => setOpen(false)}/>;
              })}
            </section>;
          })}
        </div>
        <p className={`atlas-search-status ${isLoading ? "is-loading" : ""}`}
          id="atlas-search-status" aria-live="polite" hidden={!status} data-search-motion-key={"status:" + status}>{status}</p>
      </div>
    </form>
  );
}
