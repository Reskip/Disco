/** Preview references are always resolved under the authenticated owner's library. */
type Figure = { id: string; attachmentId: string; caption: string };

/** Versioned declarative article illustrations. Never embed HTML or executable code. */
export type KnowledgeInteractiveBlock = { version: 1; caption?: string } & (
  | { kind: 'bandwidth'; intensity: number; bandwidth: number }
  | {
      kind: 'budget';
      title: string;
      /** Recomputed by the server from the cited calculation. Reader assumptions stay local. */
      total: number;
      unit: string;
      partLabel: string;
      restLabel: string;
    }
  | { kind: 'table'; columns: string[]; rows: string[][] }
  | {
      kind: 'explain';
      mode: 'compare' | 'steps';
      title: string;
      /** Two to five choices, each pairing a condition or action with its consequence. */
      unit?: string;
      items: Array<{ label: string; detail: string; effect: string; value?: number }>;
    }
  | {
      kind: 'crop';
      original: Figure;
      origin: [width: number, height: number];
      /** Pixel bounds in the oriented original, exclusive right and bottom. */
      extent: [left: number, top: number, right: number, bottom: number];
    }
  | {
      kind: 'compare';
      /** Both images must have the same framing. */
      before: Figure;
      after: Figure;
      size: [width: number, height: number];
    }
  | {
      kind: 'gaps';
      gaps: Array<{
        gap: number;
        duration: number;
        km: number;
        added: number;
        times: [startUTC: string, endUTC: string];
      }>;
      /** An illustrative stop duration, never recorded history. */
      pauseSeconds: number;
      /** Initial gap number, not the row index. */
      selected?: number;
    }
  | {
      kind: 'roofline';
      /** Floating-point operations per byte. */
      examples: Array<{ label: string; intensity: number }>;
      /** Peak in TFLOP/s, sustainable bandwidth and slider bounds in TB/s. */
      peak: number;
      bandwidth: number;
      min: number;
      max: number;
      step: number;
    }
  | {
      kind: 'coverage';
      /** Stop labels in order, with a single line type per route. */
      edges: string[];
      before: number;
      total: number;
      /** Zero-based indices of route segments already covered before this trip. */
      covered: number[];
      /** Verified snapshots of the original trip. Simulations never modify these. */
      snapshot?: {
        recordedBefore: number;
        recordedAfter: number;
        /** Unmatched undirected intervals are unchanged in both snapshots. */
        unmatched: Array<{ from: string; to: string; line: string }>;
        /** Class totals and matched counts share the same network denominator. */
        classes: Array<{ line: string; total: number; before: number; after: number }>;
      };
      /** Optional matching maps with and without a visual gap. */
      map?: Figure;
      fullMap?: Figure;
      /** Index of the segment containing a tunnel, for the route schematic. */
      tunnel?: number;
    }
);
