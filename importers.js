/** Parsers for user-supplied exports. They do not contact Reddit or any archive provider. */
export function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const input = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.some((value) => value !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (quoted) throw new Error('CSV contains an unterminated quoted field.');
  row.push(field);
  if (row.some((value) => value !== '')) rows.push(row);
  if (!rows.length) return [];
  const headers = rows.shift().map((value) => value.trim().toLowerCase());
  if (headers.some((header) => !header)) throw new Error('CSV contains an empty column heading.');
  return rows.map((values, index) => {
    if (values.length > headers.length) throw new Error(`CSV row ${index + 2} has more columns than the header.`);
    return Object.fromEntries(headers.map((header, column) => [header, values[column] ?? '']));
  });
}

export function parseJsonLines(text) {
  return String(text || '').split(/\r?\n/).filter(Boolean).map((line, index) => {
    try { return JSON.parse(line); }
    catch { throw new Error(`Invalid JSONL record at line ${index + 1}.`); }
  });
}

export function normalizeExternalExport(input) {
  const json = Array.isArray(input) ? { records: input } : { ...(input || {}) };
  const posts = Array.isArray(json.posts) ? json.posts
    : Array.isArray(json.submissions) ? json.submissions
      : Array.isArray(json.submitted) ? json.submitted
        : Array.isArray(json.data?.posts) ? json.data.posts : [];
  const comments = Array.isArray(json.comments) ? json.comments
    : Array.isArray(json.userComments) ? json.userComments
      : Array.isArray(json.data?.comments) ? json.data.comments : [];
  const genericRows = Array.isArray(json.records) ? json.records
    : Array.isArray(json.items) ? json.items
      : Array.isArray(json.data) ? json.data : [];
  if (!posts.length && !comments.length && genericRows.length) {
    for (const row of genericRows) {
      const kind = String(row?.type || row?.kind || row?.__kind || '').toLowerCase();
      if (kind.includes('comment') || row?.link_id != null || row?.parent_id != null || (row?.body != null && row?.title == null)) comments.push(row);
      else posts.push(row);
    }
  }
  return { ...json, posts, comments };
}
