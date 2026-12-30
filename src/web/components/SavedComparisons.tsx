import { useEffect, useRef, useState } from "react";
import { compareContextLabel, formatAmountBasis, formatPayer } from "../format.js";
import {
  comparisonKey,
  describeChoices,
  encodeComparison,
  parseSaved,
  readSaved,
  SAVED_KEY,
  type SavedEntry,
  writeSaved,
} from "../saved.js";

export type SaveResult = "saved" | "already" | "failed";

export function useSavedComparisons() {
  const [items, setItems] = useState(readSaved);
  useEffect(() => {
    // Another tab changed the list (a null key means all storage was cleared).
    const sync = (e: StorageEvent) => {
      if (e.key === SAVED_KEY || e.key === null) setItems(readSaved());
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, []);
  // Reread before every write so a change made in another tab isn't lost.
  const write = (next: string[]) => {
    const ok = writeSaved(next);
    setItems(readSaved());
    return ok;
  };
  return {
    items,
    save: (entry: SavedEntry): SaveResult => {
      const current = readSaved();
      const key = comparisonKey(entry.link);
      const at = current.findIndex((item) => comparisonKey(parseSaved(item)?.link ?? "") === key);
      const kept = parseSaved(current[at] ?? "null");
      if (!kept) return write([JSON.stringify(entry), ...current]) ? "saved" : "failed";
      // Saved once. What the person chose themselves in either save stays their own choice.
      const now = parseSaved(JSON.stringify(entry))?.comparison.picked;
      const picked = kept.comparison.picked?.filter((name) => now?.includes(name));
      const link = encodeComparison({ ...kept.comparison, picked });
      if (link === kept.link) return "already";
      const next = JSON.stringify({ ...entry, link });
      return write(current.map((item, i) => (i === at ? next : item))) ? "saved" : "failed";
    },
    // Identical entries are interchangeable, so remove just one of them.
    remove: (item: string) => {
      const current = readSaved();
      const index = current.indexOf(item);
      return write(current.filter((_, i) => i !== index));
    },
  };
}

export function SavedComparisons(props: {
  items: string[];
  snapshotId: string | null;
  onRemove: (item: string) => boolean;
}) {
  const entries = props.items.map(parseSaved);
  const summaryRef = useRef<HTMLElement>(null);
  const [failed, setFailed] = useState(false);
  return (
    <details className="card py-2 text-sm">
      <summary ref={summaryRef} className="filter-toggle">
        Saved comparisons ({props.items.length})
      </summary>
      <div className="space-y-3 pt-1 pb-2">
        <p className="text-slate-600 dark:text-slate-300">
          {props.items.length === 0 && "Nothing saved yet. Use Save next to a comparison. "}
          Saved only in this browser. Your choices are stored, not the prices.
        </p>
        {failed && (
          <p role="alert" className="text-rose-900 dark:text-rose-100">
            Couldn't delete it. Your browser may be blocking storage.
          </p>
        )}
        {props.items.length > 0 && (
          <ul
            aria-label="Saved comparisons"
            className="divide-y divide-slate-200 border-t border-slate-200 dark:divide-slate-800 dark:border-slate-800"
          >
            {props.items.map((item, i) => {
              const earlierCopies = props.items.slice(0, i).filter((x) => x === item).length;
              const entry = entries[i];
              const repeatedName =
                entry && entries.some((other, index) => index !== i && other?.name === entry.name);
              const context = entry && compareContextLabel(entry.comparison.params);
              const { payer_canonical, line_of_business, amount_basis } =
                entry?.comparison.params ?? {};
              const choices = entry ? describeChoices(entry.comparison) : [];
              const details = choices
                .filter(([label]) =>
                  ["Quality measure", "How the rate was set", "Price matching"].includes(label),
                )
                .map(([label, value]) => `${label}: ${value}`)
                .join(", ");
              const label =
                entry &&
                `${entry.name}, ${context}, ${details}, snapshot ${entry.comparison.snapshot_id}, item ${i + 1}`;
              return (
                <li
                  key={`${earlierCopies}:${item}`}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
                >
                  <div className="min-w-0 flex-1 basis-60 space-y-1">
                    {entry ? (
                      <>
                        <a
                          className="link"
                          href={entry.link}
                          aria-label={repeatedName && label ? label : undefined}
                        >
                          {entry.name}
                        </a>
                        <p className="text-slate-600 dark:text-slate-300">
                          {formatPayer(payer_canonical ?? "", line_of_business)},{" "}
                          {formatAmountBasis(amount_basis ?? "")}
                        </p>
                        <details>
                          <summary className="filter-toggle">All saved choices</summary>
                          <dl>
                            {choices.map(([field, value]) => (
                              <div key={field}>
                                <dt className="inline font-semibold">{field}: </dt>
                                <dd className="inline">{value}</dd>
                              </div>
                            ))}
                          </dl>
                        </details>
                        <p className="text-xs text-slate-600 dark:text-slate-300">
                          Saved{" "}
                          {new Date(entry.saved_at).toLocaleDateString("en-US", {
                            dateStyle: "medium",
                          })}
                        </p>
                        {props.snapshotId && entry.comparison.snapshot_id !== props.snapshotId && (
                          <p className="chip">Uses a data snapshot that is no longer available</p>
                        )}
                      </>
                    ) : (
                      <p>
                        This saved comparison can't be opened. It is damaged or from a different
                        version of FairCare.
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn-secondary"
                    aria-label={entry ? `Delete ${label}` : `Delete unreadable comparison ${i + 1}`}
                    onClick={() => {
                      setFailed(!props.onRemove(item));
                      summaryRef.current?.focus();
                    }}
                  >
                    Delete
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </details>
  );
}
