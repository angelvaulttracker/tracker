(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SONNY_STOCK_STORE = api;
})(typeof globalThis === 'undefined' ? window : globalThis, function() {
  const KEY = 'sonny-stock-shared-v3';
  const LEGACY = ['sonny-stock-shelf-local-v2', 'sonny-stock-shelf-local-mirror-v2', 'sonny-stock-shelf-v1'];
  const clone = value => JSON.parse(JSON.stringify(value));
  function read(storage, key) {
    try { const value = JSON.parse(storage.getItem(key)); return Array.isArray(value) ? value : null; } catch { return null; }
  }
  function load(storage) {
    const current = read(storage, KEY);
    if (current) return current;
    // Keep the original legacy keys as recovery copies. Reconcile disjoint IDs;
    // prefer the standalone page's primary snapshot for overlapping legacy IDs.
    const result = new Map();
    for (const key of [...LEGACY].reverse()) {
      for (const item of read(storage, key) || []) {
        if (!item?.id) continue;
        result.set(item.id, {...result.get(item.id), ...clone(item)});
      }
    }
    const items = [...result.values()];
    save(storage, items);
    return items;
  }
  function save(storage, items) { storage.setItem(KEY, JSON.stringify(items)); }
  function takeCopy(item, blank) {
    const copies = Array.isArray(item.collectionCopies) ? item.collectionCopies : [];
    // Untracked legacy stock units are returned first; they must not steal a
    // snapshot belonging to a later transferred copy in the same stock group.
    const untracked = Math.max(0, Number(item.quantity || 1) - copies.length);
    return {detail: clone(untracked ? blank : copies[0] || blank), remaining: clone(untracked ? copies : copies.slice(1))};
  }
  function fromBackup(data) {
    for (const key of [KEY, ...LEGACY]) if (Array.isArray(data?.[key])) return clone(data[key]);
    return undefined;
  }
  return {KEY, LEGACY, load, save, takeCopy, fromBackup};
});
