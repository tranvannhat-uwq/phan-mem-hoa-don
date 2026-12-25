// The cache is private to a live login. It contains private copies of wire
// rows only, never state objects that the UI, Realtime or invoice editor mutate.
const LIMIT = 5000;
const invalid = () => new Error('Dữ liệu đồng bộ không đầy đủ. Vui lòng tải lại.');
async function validator(text) {
  const digest = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

export async function decodeListDelta(data, previous) {
  const cols = typeof data?.cols === 'string' ? JSON.parse(data.cols) : null;
  if (data?.version !== 1 || !Array.isArray(data.rows) || data.count !== data.rows.length
      || data.count > LIMIT || !Array.isArray(cols) || !cols.every(k => typeof k === 'string')
      || new Set(cols).size !== cols.length || (data.count && !cols.includes('id'))) throw invalid();
  const seen = new Set();
  return Promise.all(data.rows.map(async entry => {
    let pair;
    if (Number.isSafeInteger(entry) && entry > 0 && entry <= previous.length) {
      pair = previous[entry-1];
    } else {
      if (typeof entry !== 'string') throw invalid();
      const values = JSON.parse(entry);
      if (!Array.isArray(values) || values.length !== cols.length) throw invalid();
      pair = [await validator(data.cols + entry), Object.fromEntries(cols.map((key,i)=>[key,values[i]]))];
    }
    const id=pair[1].id;
    if (!id || seen.has(id)) throw invalid();
    seen.add(id);
    return pair;
  }));
}

export function createListReader() {
  const cache = new Map();
  let unavailable = false;
  return async function read(client, kind, filters, legacy, current) {
    if (!current()) throw invalid();
    if (unavailable || filters.p_search?.length > 256 || filters.p_ids?.length > 10000) return legacy();
    // One raw row per ID. Windows and searches can reuse overlapping results.
    const previous = cache.get(kind) || [];
    const { data, error } = await client.rpc('rpc_list_delta', {
      p_kind:kind, p_known:previous.map(pair => pair[0]), ...filters
    });
    if (!current()) throw invalid();
    if (error) {
      if (!['42883','PGRST202'].includes(error.code)) throw error;
      unavailable = true;
      return legacy();
    }
    if (data?.paged === true) return legacy();
    const next = await decodeListDelta(data, previous);
    if (!current()) throw invalid();
    // Old rows outside a window are only candidates for the next server check.
    // Only the rows explicitly selected by this response are ever published.
    if (kind === 'orders' && (filters.p_search || filters.p_start || filters.p_end)) {
      const ids = new Set(next.map(pair => pair[1].id));
      cache.set(kind, next.concat(previous.filter(pair => !ids.has(pair[1].id))).slice(0,LIMIT));
    } else cache.set(kind,next);
    return structuredClone(next.map(pair => pair[1]));
  };
}
