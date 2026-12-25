import { useEffect, useRef, useState } from "react";
import { compareContextLabel } from "../format.js";
import { parseSaved, readSaved, SAVED_KEY, type SavedEntry, writeSaved } from "../saved.js";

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
  const write = (next: unknown[]) => {
    const ok = writeSaved(next);
    setItems(readSaved());
    return ok;
  };
  return {
    items,
    save: (entry: SavedEntry): SaveResult => {
      const current = readSaved();
      if (current.some((item) => parseSaved(item)?.link === entry.link)) return "already";
      return write([entry, ...current]) ? "saved" : "failed";
    },
    remove: (item: unknown) => {
      const target = JSON.stringify(item);
      return write(readSaved().filter((other) => JSON.stringify(other) !== target));
    },
  };
}

export function SavedComparisons(props: {
  items: unknown[];
  snapshotId: string | null;
  onOpen: (link: string) => void;
  onRemove: (item: unknown) => boolean;
}) {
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
          <p role="alert" className="text-rose-700 dark:text-rose-300">
            Couldn't delete it. Your browser may be blocking storage.
          </p>
        )}
        {props.items.length > 0 && (
          <ul
            aria-label="Saved comparisons"
            className="divide-y divide-slate-200 border-t border-slate-200 dark:divide-slate-800 dark:border-slate-800"
          >
            {props.items.map((item) => {
              const entry = parseSaved(item);
              const context = entry && compareContextLabel(entry.comparison.params);
              return (
                <li
                  key={JSON.stringify(item)}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
                >
                  <div className="min-w-0 flex-1 basis-60 space-y-1">
                    {entry ? (
                      <>
                        <a
                          className="link"
                          href={entry.link}
                          onClick={(e) => {
                            // Following the link already in the address bar fires no hashchange.
                            if (e.currentTarget.hash === window.location.hash)
                              props.onOpen(entry.link);
                          }}
                        >
                          {entry.name}
                        </a>
                        <p className="text-slate-600 dark:text-slate-300">{context}</p>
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
                    aria-label={
                      entry ? `Delete ${entry.name}, ${context}` : "Delete unreadable comparison"
                    }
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
