/**
 * Undo pop-ups for deck changes. base.html loads this on every page, after app.js.
 *
 * Pending ones are kept in the browser tab's sessionStorage as {id, change, expiresAt},
 * so that they follow the user from page to page. If the browser doesn't allow that,
 * they work on the current page only. ``change`` is what the server returned for the
 * edit: {deck_id, kind, deltas}, see deck_edit.py.
 */
window.UndoToasts = (() => {
  const STORAGE_KEY = 'mtg_undo';
  const LIFETIME = 15000;
  const MESSAGE_TIME = 5000;   // a refusal can arrive when the time is nearly up
  const DONE_TIME = 600;       // see finishUndo
  const SPACE_AROUND = 32;     // px, above and below the stack together

  /*
   * Oldest first. Besides what is stored, an entry has:
   * - undoing: Undo was clicked and there is no answer yet
   * - done: it was undone
   * - message: why the undo failed
   * - unsaved: not to be stored now, see failUndo
   * - hideAt: when it goes, if that isn't expiresAt
   * - el: its element
   */
  let entries = load();
  let ticker = null;
  let spaceHeight = 0;
  let runUndo = (deckId, send) => send();

  const stack = document.createElement('div');
  stack.className = 'undo-stack';
  stack.setAttribute('role', 'region');
  stack.setAttribute('aria-label', 'Undo deck changes');
  // Screen readers get each change once from here, and not the countdown
  const status = document.createElement('div');
  status.className = 'undo-status';
  status.setAttribute('role', 'status');
  // Room below the page's content, so that its end can scroll clear of the pop-ups.
  // Its height is --undo-space, because Edit Deck has the room elsewhere (decks.css).
  const space = document.createElement('div');
  space.className = 'undo-space';
  document.body.append(space, stack, status);

  // ── Storage ─────────────────────────────────────────────────────────────────
  function load() {
    let stored;
    try {
      stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY));
    } catch (e) { /* blocked, or not ours */ }
    return Array.isArray(stored) ? stored.filter(isUsable).map(toStored) : [];
  }

  /** Only what is stored, without the fields an entry gets while it is on the page. */
  function toStored({ id, change, expiresAt }) {
    return { id, change, expiresAt };
  }

  function isUsable(entry) {
    if (!Number.isInteger(entry?.id) || !Number.isInteger(entry.expiresAt)) return false;
    const left = entry.expiresAt - Date.now();
    const { deck_id: deckId, deltas } = entry.change ?? {};
    return left > 0 && left <= LIFETIME && Number.isInteger(deckId)
      && Array.isArray(deltas) && deltas.length > 0 && deltas.every(isDelta);
  }

  /** The fields used here; the server checks them all. */
  function isDelta(delta) {
    const isText = value => value == null || typeof value === 'string';
    return typeof delta?.name === 'string' && delta.name !== '' && Number.isInteger(delta.qty) && delta.qty !== 0
      && isText(delta.set_code) && isText(delta.collector_number);
  }

  /** True while the change can still be undone. */
  function isPending(entry) {
    return !entry.undoing && !entry.done && entry.expiresAt > Date.now();
  }

  function save() {
    const pending = entries.filter(e => isPending(e) && !e.unsaved).map(toStored);
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(pending));
    } catch (e) {
      // Blocked or full. What is stored is out of date: it could offer a used undo again.
      try { sessionStorage.removeItem(STORAGE_KEY); } catch (e2) { /* blocked */ }
    }
  }

  // ── Text ────────────────────────────────────────────────────────────────────
  /** What a change did, such as "− Cancel  + Counterspell". Plain text, not HTML. */
  function label({ kind, deltas }) {
    const from = deltas.find(d => d.qty < 0);
    const to = deltas.find(d => d.qty > 0);
    if (from && to && (kind === 'section' || kind === 'printing')) {
      const card = to.qty > 1 ? `${to.name} ×${to.qty}` : to.name;
      return kind === 'section' ? `${card} → ${sectionName(to)}` : `${card}: ${printingText(from, to)}`;
    }
    // Copies of several printings count as one card
    const counts = new Map();
    for (const { name, qty } of [...deltas].sort((a, b) => Math.sign(a.qty) - Math.sign(b.qty))) {
      const text = `${qty < 0 ? '−' : '+'}\n${name}`;
      counts.set(text, (counts.get(text) || 0) + Math.abs(qty));
    }
    return [...counts].map(([text, count]) => text.replace('\n', () => `${count > 1 ? count : ''} `)).join('  ');
  }

  function sectionName(delta) {
    return delta.is_commander ? 'commander' : delta.is_sideboard ? 'sideboard' : 'mainboard';
  }

  function printingText(from, to) {
    const set = d => d.set_code || '—';
    if (set(from) !== set(to)) return `${set(from)} → ${set(to)}`;
    // Within one set, show what differs
    const withFinish = (d, text) => (d.foil ? `${text} foil` : text);
    const numbers = [from, to].map(d => d.collector_number);
    if (numbers.every(Boolean) && numbers[0] !== numbers[1]) {
      return [from, to].map(d => withFinish(d, `${set(d)} ${d.collector_number}`)).join(' → ');
    }
    if (from.foil !== to.foil) return [from, to].map(d => withFinish(d, set(d))).join(' → ');
    return `another ${set(from)} printing`;   // a number is unknown
  }

  // ── Drawing ─────────────────────────────────────────────────────────────────
  function createElement(entry) {
    const el = document.createElement('div');
    el.className = 'undo-toast';
    el.innerHTML = `
      <div class="undo-toast-text">
        <div class="undo-toast-label"></div>
        <div class="undo-toast-message"></div>
      </div>
      <span class="undo-toast-time" aria-hidden="true"></span>
      <button type="button" class="btn btn-ghost btn-sm"></button>`;
    el.querySelector('button').addEventListener('click', () => undo(entry));
    return el;
  }

  function draw(entry) {
    if (!entry.el) {
      entry.el = createElement(entry);
      stack.append(entry.el);
    }
    const setText = (selector, text) => {
      const el = entry.el.querySelector(selector);
      if (el.textContent !== text) el.textContent = text;
    };
    const text = label(entry.change);
    const pending = isPending(entry);
    setText('.undo-toast-label', text);
    setText('.undo-toast-message', entry.message || '');
    setText('.undo-toast-time', pending ? `${Math.ceil((entry.expiresAt - Date.now()) / 1000)}s` : '');
    setText('button', entry.done ? 'Undone' : entry.undoing ? 'Undoing…' : 'Undo');
    const button = entry.el.querySelector('button');
    button.setAttribute('aria-label', `${button.textContent}: ${text}`);
    button.disabled = !pending;
  }

  /** Remove what has run out and update the countdowns. */
  function tick() {
    const now = Date.now();
    entries.filter(e => !e.undoing && now >= (e.hideAt ?? e.expiresAt)).forEach(remove);
    entries.forEach(draw);
    fitSpace();
    if (entries.length && !ticker) ticker = setInterval(tick, 250);
    if (!entries.length) {
      clearInterval(ticker);
      ticker = null;
    }
  }

  /**
   * Make the space as high as the stack. The part of it that is on screen stays until
   * the user scrolls up: without it, the page would be too short and would jump.
   */
  function fitSpace() {
    const needed = entries.length ? stack.offsetHeight + SPACE_AROUND : 0;
    const page = document.documentElement;
    const below = page.scrollHeight - window.innerHeight - window.scrollY;
    const height = Math.ceil(Math.max(needed, spaceHeight - Math.max(0, below)));
    if (height === spaceHeight) return;
    spaceHeight = height;
    page.style.setProperty('--undo-space', `${height}px`);
  }

  function remove(entry) {
    entries = entries.filter(e => e !== entry);
    entry.el?.remove();
  }

  /** Scroll to a pop-up when there are too many to show. */
  function reveal(entry) {
    stack.scrollTop = entry.el.offsetTop;
  }

  /** Store and draw after a change to ``entries``. */
  function update() {
    save();
    tick();
  }

  // ── Changes and undoing ─────────────────────────────────────────────────────
  function sameSlot(a, b) {
    return ['name', 'scryfall_id', 'foil', 'is_commander', 'is_sideboard'].every(key => a[key] === b[key]);
  }

  /** The pending − / + on the same row that this one adds to. */
  function findMergeable(change) {
    const isSingle = c => c.kind === 'qty' && c.deltas.length === 1;
    if (!isSingle(change)) return undefined;
    return entries.find(e => isPending(e) && isSingle(e.change) && e.change.deck_id === change.deck_id
      && sameSlot(e.change.deltas[0], change.deltas[0]));
  }

  /** Offer to undo a change that was just made. */
  function push(change) {
    if (!change?.deltas?.length) return;
    const expiresAt = Date.now() + LIFETIME;
    let entry = findMergeable(change);
    if (entry) {
      const [delta] = entry.change.deltas;
      const qty = delta.qty + change.deltas[0].qty;
      if (qty === 0) {   // back to where it started
        remove(entry);
        update();
        status.textContent = '';
        return;
      }
      entry.change = { ...entry.change, deltas: [{ ...delta, qty }] };
      Object.assign(entry, { expiresAt, message: '', hideAt: undefined });
    } else {
      entry = { id: Math.max(0, ...entries.map(e => e.id)) + 1, change, expiresAt };
      entries.push(entry);
    }
    update();
    reveal(entry);
    status.textContent = label(entry.change);
  }

  function undo(entry) {
    if (!isPending(entry)) return;
    entry.undoing = true;
    entry.message = '';
    entry.clickedAt = Date.now();
    // Out of the storage before the request: the server would apply it a second time
    update();
    runUndo(entry.change.deck_id, () => sendUndo(entry));
  }

  /** Never rejects: the pop-up itself shows what went wrong. */
  async function sendUndo(entry) {
    const { deck_id: deckId, deltas } = entry.change;
    let error = null;
    try {
      await apiFetch(`/api/decks/${deckId}/undo`, { method: 'POST', body: JSON.stringify({ deltas }) });
    } catch (err) {
      error = err;
    }
    entry.undoing = false;
    if (error) failUndo(entry, error);
    else finishUndo(entry);
  }

  /** Stay for a moment, so that a double click doesn't land on what moves into its place. */
  function finishUndo(entry) {
    entry.done = true;
    entry.hideAt = entry.clickedAt + DONE_TIME;
    status.textContent = `Undone: ${label(entry.change)}`;
    update();
    document.dispatchEvent(new CustomEvent('deck-changed', { detail: { deckId: entry.change.deck_id } }));
  }

  function failUndo(entry, error) {
    if (!entries.includes(entry)) return;   // its deck was deleted
    entry.message = error.message;
    if (!error.status) {
      entry.message = 'No answer from the app. Check the deck before you try again.';
      // Leaving the page also ends the request like this, and the server may have
      // done it. So only store it again if this page is still here in a second.
      entry.unsaved = true;
      setTimeout(() => { entry.unsaved = false; save(); }, 1000);
    }
    entry.hideAt = Math.max(entry.expiresAt, Date.now() + MESSAGE_TIME);
    status.textContent = entry.message;
    update();
    reveal(entry);
  }

  /** Forget the changes of a deck that was deleted. */
  function dropDeck(deckId) {
    entries.filter(e => e.change.deck_id === Number(deckId)).forEach(remove);
    update();
  }

  /** Let the page decide when an undo is sent: ``run(deckId, send)`` has to call ``send`` once. */
  function runWith(run) {
    runUndo = run;
  }

  window.addEventListener('beforeunload', (e) => {
    if (entries.some(entry => entry.undoing)) e.preventDefault();
  });

  window.addEventListener('scroll', () => { if (spaceHeight) fitSpace(); }, { passive: true });

  // Back and Forward can bring back the page as it was left, with undos used since then
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    entries.filter(entry => !entry.undoing).forEach(remove);
    entries.push(...load());
    update();
  });

  update();
  return { push, dropDeck, label, runWith };
})();
