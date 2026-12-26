import { type KeyboardEvent, useState } from "react";

// Small groups keep normal Tab order. For large cohorts, arrows preview without committing.
export function useHospitalNavigation(keys: string[], selected: string | null) {
  const [focused, setFocused] = useState<string | null>(null);
  const entry = [focused, selected].find((k) => k !== null && keys.includes(k)) ?? keys[0];
  return (key: string) => ({
    tabIndex: keys.length <= 6 ? undefined : key === entry ? 0 : -1,
    "data-hospital-option": key,
    onKeyDown(e: KeyboardEvent<SVGGElement | HTMLButtonElement>) {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!step) return;
      const options = Array.from(
        e.currentTarget
          .closest("svg, ul")
          ?.querySelectorAll<SVGGElement | HTMLButtonElement>("[data-hospital-option]") ?? [],
      );
      const index = options.indexOf(e.currentTarget);
      if (index < 0) return;
      e.preventDefault();
      const next = options[(index + step + options.length) % options.length];
      setFocused(next?.dataset.hospitalOption ?? null);
      next?.focus();
    },
  });
}
