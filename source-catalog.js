/** Source provenance and lineage. Mirrors do not count as independent corroboration. */
export const SOURCE_CATALOG = Object.freeze({
  'arctic-shift': {
    label: 'Arctic Shift API',
    family: 'pushshift-derived',
    independentFamily: false,
    kind: 'live-archive-api',
  },
  pullpush: {
    label: 'PullPush',
    family: 'pushshift-derived',
    independentFamily: false,
    kind: 'historical-archive-api',
  },
  'arctic-shift-dump': {
    label: 'Arctic Shift dump',
    family: 'pushshift-derived',
    independentFamily: false,
    kind: 'bulk-archive',
  },
  'hf-open-index-arctic': {
    label: 'Hugging Face Arctic mirror',
    family: 'pushshift-derived',
    independentFamily: false,
    kind: 'parquet-mirror',
  },
  'reddit-official-api': {
    label: 'Reddit Data API',
    family: 'reddit-primary',
    independentFamily: true,
    kind: 'official-api-verification',
  },
  'external-export': {
    label: 'Imported external export',
    family: 'user-supplied-export',
    independentFamily: null,
    kind: 'user-provided-file',
  },
  'wayback-machine': {
    label: 'Internet Archive Wayback Machine',
    family: 'web-capture',
    independentFamily: true,
    kind: 'snapshot-verification',
  },
});

export function sourceFamilies(sources = []) {
  return [...new Set(sources.map((source) => SOURCE_CATALOG[source]?.family || `unknown:${source}`))];
}

export function sourceLabels(sources = []) {
  return sources.map((source) => SOURCE_CATALOG[source]?.label || source);
}
