import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { ComparisonResult, ProvenanceResult } from "../../shared/schemas.js";
import {
  type CompareParams,
  fetchProvenance,
  friendlyError,
  SNAPSHOT_UPDATED_MESSAGE,
} from "../api.js";
import { formatDay, hasHospitals, type PagePick } from "../format.js";
import { describeChoices, encodeComparison } from "../saved.js";
import { ProvenanceDetails, provenanceQueryKey } from "./ProvenancePanel.js";
import type { SaveResult } from "./SavedComparisons.js";

type Shown = { comparison: ComparisonResult; query: CompareParams };

/** Sources for every price file with this code, fetched only when the user prints. */
function usePrintSources({ comparison, query }: Shown) {
  const params = {
    snapshot_id: comparison.snapshot_id,
    code_type: query.code_type,
    billing_code: query.billing_code,
  };
  return useQuery({
    queryKey: provenanceQueryKey(params),
    queryFn: ({ signal }) => fetchProvenance(params, signal),
    enabled: false,
    retry: false,
    networkMode: "always", // Report being offline now instead of printing after a reconnect.
  });
}

function Choices({ comparison: c, query }: Shown) {
  const label = [...c.hospitals, ...c.unrated_hospitals].find((h) => h.quality)?.quality
    ?.measure_label;
  return (
    <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-2 print:grid-cols-2">
      {describeChoices({ snapshot_id: c.snapshot_id, params: query }, label).map(
        ([term, value]) => (
          <div key={term} className="min-w-0">
            <dt className="inline font-semibold">{term}: </dt>
            <dd className="inline">{value}</dd>
          </div>
        ),
      )}
    </dl>
  );
}

const SAVE_MESSAGE: Record<SaveResult, string> = {
  saved: "Saved in this browser. Find it under Saved comparisons.",
  already: "This comparison is already saved.",
  failed:
    "Couldn't save. Your browser's storage is full or blocked. You can share a link to keep this comparison instead.",
};

/** The price files behind every hospital shown, or null when any is missing or from other data. */
function completeSources(c: ComparisonResult, sources: ProvenanceResult | undefined) {
  if (sources?.snapshot_id !== c.snapshot_id) return null;
  const files = new Set([...c.hospitals, ...c.unrated_hospitals].map((h) => h.mrf_id));
  const mrf_sources = sources.mrf_sources.filter((s) => files.has(s.mrf_id));
  return new Set(mrf_sources.map((s) => s.mrf_id)).size === files.size
    ? { ...sources, mrf_sources }
    : null;
}

/** Share, save and print the comparison on screen. */
export function ComparisonActions(
  props: Shown & {
    /** False once the user has asked for a different comparison than the one still shown. */
    current: boolean;
    /** What the page picked itself, so a link can say so. */
    picked?: readonly PagePick[];
    onSave: (link: string) => SaveResult;
    onRefreshSnapshot: () => void;
  },
) {
  const { comparison, query, picked } = props;
  const link = encodeComparison({ snapshot_id: comparison.snapshot_id, params: query, picked });
  const shareUrl = () => `${window.location.origin}${window.location.pathname}${link}`;
  const [message, setMessage] = useState<ReactNode>(null);
  const [sharing, setSharing] = useState(false);
  const panelId = useId();
  const shareRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLElement>(null);
  const urlRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (sharing) panelRef.current?.focus();
  }, [sharing]);

  const sources = usePrintSources(props);
  const [readyToPrint, setReadyToPrint] = useState<typeof sources.data>();
  // Print once the sources that just arrived are in the document.
  useEffect(() => {
    if (!readyToPrint || readyToPrint !== sources.data) return;
    setReadyToPrint(undefined);
    window.print();
  }, [readyToPrint, sources.data]);
  // The request a print is waiting for; null when idle or cancelled by a new choice.
  const printRequest = useRef<symbol>(null);
  useEffect(() => {
    if (props.current) return;
    printRequest.current = null;
    setReadyToPrint(undefined);
    setMessage(null);
  }, [props.current]);
  const print = async () => {
    if (printRequest.current) return;
    const request = Symbol();
    printRequest.current = request;
    setMessage("Loading price sources to print…");
    const result = await sources.refetch();
    if (request !== printRequest.current) return;
    printRequest.current = null;
    if (result.isSuccess && completeSources(comparison, result.data.data)) {
      setMessage(null);
      setReadyToPrint(result.data);
    } else if (friendlyError(result.error) === SNAPSHOT_UPDATED_MESSAGE) {
      setMessage(
        <>
          {SNAPSHOT_UPDATED_MESSAGE}{" "}
          <button type="button" className="link min-h-10" onClick={props.onRefreshSnapshot}>
            Refresh
          </button>
        </>,
      );
    } else {
      setMessage("Couldn't load the price sources, so nothing was printed. Please try again.");
    }
  };

  const closeShare = () => {
    setSharing(false);
    setMessage(null);
    shareRef.current?.focus();
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl());
      setMessage("Link copied.");
    } catch {
      urlRef.current?.focus();
      setMessage("Couldn't copy automatically. The link is selected, so you can copy it now.");
    }
  };

  return (
    <div className="space-y-3 print:hidden">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          ref={shareRef}
          className="btn-secondary"
          aria-expanded={sharing}
          aria-controls={sharing ? panelId : undefined}
          onClick={() => (sharing ? closeShare() : setSharing(true))}
        >
          Share
        </button>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setMessage(SAVE_MESSAGE[props.onSave(link)])}
        >
          Save
        </button>
        <button type="button" className="btn-secondary" onClick={print}>
          Print
        </button>
      </div>
      {sharing && (
        <section
          id={panelId}
          ref={panelRef}
          tabIndex={-1}
          aria-label="Share this comparison"
          className="card space-y-3 text-sm"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-semibold">Share this comparison</h3>
            <button type="button" className="btn-secondary" onClick={closeShare}>
              Close
            </button>
          </div>
          <p>
            Anyone with this link can see the choices below, including your insurance payer and plan
            type. It doesn't include what you typed in search.
          </p>
          <Choices comparison={comparison} query={query} />
          <div className="flex flex-wrap gap-2">
            <input
              ref={urlRef}
              className="input flex-1 basis-60"
              readOnly
              value={shareUrl()}
              aria-label="Comparison link"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="btn-primary" onClick={copy}>
              Copy link
            </button>
          </div>
        </section>
      )}
      <p role="status" className="text-sm text-slate-900 empty:hidden dark:text-slate-100">
        {message}
      </p>
    </div>
  );
}

/** Paper-only: the full set of choices, plus where and when each price was published. */
export function PrintDetails(props: Shown) {
  const { comparison: c } = props;
  const sources = completeSources(c, usePrintSources(props).data?.data);
  return (
    <div className="hidden space-y-4 text-sm print:block">
      <section className="break-inside-avoid space-y-2">
        <h2 className="section-heading">About this comparison</h2>
        <Choices {...props} />
        {sources && <p>Data snapshot created: {formatDay(sources.created_at)}</p>}
      </section>
      {hasHospitals(c) && (
        <section className="space-y-2">
          <h2 className="section-heading">Price sources</h2>
          {sources ? (
            <ProvenanceDetails data={sources} />
          ) : (
            <p>Sources aren't included. Use the Print button in FairCare to add them.</p>
          )}
        </section>
      )}
    </div>
  );
}
