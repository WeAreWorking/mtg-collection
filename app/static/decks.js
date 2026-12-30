/**
 * Decks page: the deck list, the deck view and Edit Deck.
 * Uses the shared helpers in app.js, which base.html loads first.
 */

// ── State ─────────────────────────────────────────────────────────────────────
let currentDeckId = null;
let currentDeck = null;
let deckRequest = 0;            // ignore decks that arrive after a newer request
let deckReload = null;          // the reload that is running
let deckOutdated = false;       // the last reload failed, so currentDeck may be old
let deckListRequest = 0;
let editing = false;
let pickingCommander = false;   // the list behind "Set commander" is open

let edits = [];                 // edits that wait or run, in click order; see queueEdit
let editMessages = [];          // {text, inFinder} since the queue was last empty
let reloadMessage = '';
let printingTarget = null;      // the deck row whose printings are on show, from targetOf
let lastClick = null;           // for isRepeatClick
let keyboardClick = false;      // the last click came from the keyboard

let finderTab = 'search';       // 'search' | 'recommended' | 'favourites'
let searchOptions = newSearchOptions();   // of the Search tab
let finderRequest = 0;
let finderCards = null;         // the results on show; null when there are none to use
let finderLimited = false;      // the search may have found more than it lists
let finderEmptyHtml = '';       // shown instead of an empty list
let finderSearchTimer = null;
let replacing = null;           // the deck row the finder replaces, from targetOf
let selectedPrinting = {};      // card name -> owned printing chosen in the finder

const phoneLayout = window.matchMedia('(max-width: 899px)');   // as in decks.css

const SEARCH_LIMIT = 60;   // as in /api/collection/search

function newSearchOptions() {
  return { text: false, colors: [], exact: false };
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function _normalizeIdentity(value) {
  if (!value) return [];
  const parts = Array.isArray(value) ? value : String(value).split(',');
  return parts.map(p => String(p).trim().toUpperCase()).filter(c => ['W','U','B','R','G'].includes(c));
}

function _identityLabel(identity) {
  if (identity == null) return 'no commander yet — all colours allowed';
  if (!identity.length) return 'colourless';
  return identity.join('');
}

function _identitySymbols(identity) {
  if (!identity || !identity.length) return '(colourless)';
  return _normalizeIdentity(identity).map(c => `<img src="/static/mana/${c}.svg" class="mana-symbol" alt="{${c}}" title="{${c}}" onerror="this.onerror=null; this.src='https://svgs.scryfall.io/card-symbols/${c}.svg';" />`).join('');
}

function isCommanderDeck(deck) {
  const fmt = ((deck?.format || '').trim() || 'Commander').toLowerCase();
  return fmt.includes('commander') || fmt.includes('edh');
}

function hasCommander(deck) {
  return (deck?.cards || []).some(c => c.is_commander);
}

function sumCopies(cards) {
  return cards.reduce((sum, c) => sum + (c.quantity || 1), 0);
}

function expectedDeckSize(format, totalQty) {
  const raw = (format || '').trim();
  // Empty or numeric formats (Archidekt format IDs) count as Commander (100).
  const fmt = (!raw || /^\d+$/.test(raw)) ? 'commander' : raw.toLowerCase();
  let expected = 60;
  if (fmt.includes('commander') || fmt.includes('edh')) expected = 100;
  else if (fmt.includes('draft') || fmt.includes('sealed')) expected = 40;
  const ok = totalQty === expected;
  return {
    expected,
    ok,
    warning: ok ? null : `Deck has ${totalQty} cards (expected ${expected} for ${fmt || 'format'})`,
  };
}

/** Set, number and finish only: a deck doesn't care which box a card is in. */
function shortPrintingLabel(p) {
  return [p.set_code || '—', p.collector_number, p.foil ? '✦ Foil' : ''].filter(Boolean).join(' ');
}

/** Sort by that label, with 9 before 10. */
function byPrinting(a, b) {
  return shortPrintingLabel(a).localeCompare(shortPrintingLabel(b), undefined, { numeric: true });
}

/** Copies of a printing in the open deck, and copies it could still get: decks may share, one deck can't double up. */
function usedHere(p) {
  return p.decks.find(d => d.id === currentDeckId)?.quantity || 0;
}
function roomHere(p) {
  return p.quantity - usedHere(p);
}

/**
 * Order for choosing: printings with copies in other decks that this one could still share,
 * by the reuse order of those decks. Then the rest, then those with no copies left for this deck.
 */
const RANK_FREE = 1e6;
const RANK_FULL = 1e7;
function printingRank(p) {
  if (roomHere(p) <= 0) return RANK_FULL;
  const lenders = p.decks.filter(d => d.id !== currentDeckId && d.quantity > usedHere(p));
  return Math.min(RANK_FREE, ...lenders.map(d => d.order));
}

/** Why this deck can't get that many more copies, or nothing. */
function roomProblem(p, count) {
  if (count <= roomHere(p)) return '';
  const used = usedHere(p);
  return `You own ${p.quantity} of ${shortPrintingLabel(p)}${used ? `, and this deck already has ${used}` : ''}. Choose another printing.`;
}

/** Copies of a printing that no deck uses. Below 0 when decks share one. */
function sparePrintings(p) {
  return p.quantity - p.decks.reduce((sum, d) => sum + d.quantity, 0);
}

/** The decks that use a printing, the open one first unless ``others`` leaves it out. HTML. */
function printingDecks(p, others = false) {
  const own = d => d.id === currentDeckId;
  const decks = [...(others ? [] : p.decks.filter(own)), ...p.decks.filter(d => !own(d))];
  return decks.map(d => escHtml(`${own(d) ? 'this deck' : d.name}${d.quantity > 1 ? ` ×${d.quantity}` : ''}`)).join(', ');
}

function _resolveSelectedPrinting(result) {
  const prints = result.printings || [];
  if (!prints.length) return null;
  const selectedId = selectedPrinting[result.name];
  if (selectedId != null) {
    const found = prints.find(p => String(p.id) === String(selectedId));
    if (found) return found;
  }
  // The one the server's _fill() would start with
  return [...prints].sort((a, b) => printingRank(a) - printingRank(b))[0];
}

function _fmtPct(x) {
  const pct = (x || 0) * 100;
  return pct >= 10 ? `${Math.round(pct)}%` : `${pct.toFixed(1)}%`;
}

/** Set innerHTML but keep the images already loaded, so the page doesn't flicker. */
function replaceHtml(container, html) {
  const loaded = new Map();
  container.querySelectorAll('img[data-keep]').forEach(img => loaded.set(img.dataset.keep, img));
  container.innerHTML = html;
  container.querySelectorAll('img[data-keep]').forEach(img => {
    const old = loaded.get(img.dataset.keep);
    if (!old) return;
    loaded.delete(img.dataset.keep);
    img.replaceWith(old);
  });
}

function thumbHtml(card, imageUri) {
  return imageUri
    ? `<img src="${escHtml(imageUri)}" data-keep="${escHtml(`${card.name}|${imageUri}`)}" class="deck-card-thumb" alt="" loading="lazy" />`
    : '<span class="deck-card-thumb deck-card-thumb-blank"></span>';
}

/**
 * True for the second click of a double click. Rows move up after an edit, so
 * that click would land on another card. Clicks with the same ``key`` all count.
 */
function isRepeatClick(e, key = null) {
  const previous = lastClick;
  lastClick = { time: performance.now(), x: e.clientX, y: e.clientY, key };
  return e.detail !== 0 && previous !== null && !(key && key === previous.key)
    && lastClick.time - previous.time < 500
    && Math.hypot(e.clientX - previous.x, e.clientY - previous.y) < 8;
}

function showMessage(id, message) {
  const el = document.getElementById(id);
  el.textContent = message || '';
  el.classList.toggle('hidden', !message);
}

/** Messages for the finder show above the deck when the finder is out of sight. */
function renderMessages() {
  const inFinder = m => m.inFinder && finderOnShow();
  const text = messages => messages.map(m => m.text).join('\n');
  showMessage('finder-message', text(editMessages.filter(inFinder)));
  showMessage('deck-message', [text(editMessages.filter(m => !inFinder(m))), reloadMessage].filter(Boolean).join('\n'));
}

function addMessage(text, inFinder = false) {
  if (!editMessages.some(m => m.text === text)) editMessages.push({ text, inFinder });
  renderMessages();
}

/** Clear the messages of earlier edits, unless some are still running: those belong together. */
function clearMessages() {
  if (!edits.length) editMessages = [];
  renderMessages();
}

// ── Page setup ────────────────────────────────────────────────────────────────
function initDecksPage() {
  loadNavStats();
  loadDeckList();

  const onClick = (id, handler) => document.getElementById(id).addEventListener('click', handler);
  const closeOnBackdrop = (id, close) => {
    const overlay = document.getElementById(id);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  };

  onClick('btn-create-deck', openDeckCreateModal);
  onClick('deck-create-modal-close', closeDeckCreateModal);
  onClick('btn-cancel-deck-create', closeDeckCreateModal);
  closeOnBackdrop('deck-create-modal', closeDeckCreateModal);
  document.getElementById('deck-create-form').addEventListener('submit', createDeck);

  onClick('deck-panel-back', closeDeckPanel);
  onClick('btn-edit-deck', () => setEditing(true));
  onClick('btn-edit-done', () => setEditing(false));

  onClick('btn-deck-details', openDeckEditModal);
  onClick('deck-edit-modal-close', closeDeckEditModal);
  onClick('btn-cancel-deck-edit', closeDeckEditModal);
  closeOnBackdrop('deck-edit-modal', closeDeckEditModal);
  document.getElementById('deck-edit-form').addEventListener('submit', saveDeckEdit);

  initDeleteDialog(onClick, closeOnBackdrop);

  const cardsEl = document.getElementById('deck-panel-cards');
  cardsEl.addEventListener('click', onDeckClick);
  cardsEl.addEventListener('keydown', onDeckKeydown);
  document.getElementById('deck-commander-prompt').addEventListener('click', onCommanderPromptClick);

  initFinder(onClick);
  initPrintingPicker();

  // Messages stick below the navbar, the toolbar below those and the finder below
  // all three. Their heights depend on the width and on the messages.
  const sticky = { '--navbar-height': '.navbar', '--message-height': '#deck-message', '--toolbar-height': '.deck-toolbar-edit' };
  const measure = new ResizeObserver(() => {
    for (const [name, selector] of Object.entries(sticky)) {
      document.documentElement.style.setProperty(name, `${document.querySelector(selector).offsetHeight}px`);
    }
  });
  Object.values(sticky).forEach(selector => measure.observe(document.querySelector(selector)));

  // Undos take their turn between the edits: a − or + sends the new quantity, which
  // could overwrite an undo sent beside it.
  window.UndoToasts?.runWith((deckId, send) => queueEdit({ deckId, send }));
  document.addEventListener('deck-changed', (e) => {
    if (edits.length) return;   // the queue reloads the deck itself
    if (currentDeckId !== null && Number(e.detail?.deckId) === currentDeckId) refreshDeck();
  });
  // Back and Forward can bring back this page with decks that were changed since
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    loadDeckList();
    if (currentDeckId !== null) refreshDeck();
  });

  window.addEventListener('beforeunload', (e) => {
    if (edits.some(edit => !edit.settled)) e.preventDefault();
  });
}

// ── Creating a deck, and its name and format ──────────────────────────────────
function openDeckCreateModal() {
  const modal = document.getElementById('deck-create-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  const fmtSel = document.getElementById('create-deck-format-select');
  if (fmtSel) fmtSel.value = 'Commander';
  const nameInput = document.getElementById('create-deck-name-input');
  if (nameInput) setTimeout(() => nameInput.focus(), 0);
}

function closeDeckCreateModal() {
  document.getElementById('deck-create-modal')?.classList.add('hidden');
}

async function createDeck(e) {
  e.preventDefault();
  const name = (document.getElementById('create-deck-name-input')?.value || '').trim();
  const format = (document.getElementById('create-deck-format-select')?.value || '').trim() || 'Commander';
  const description = document.getElementById('create-deck-desc-input')?.value || '';
  if (!name) { alert('Deck name is required.'); return; }
  try {
    const deck = await apiFetch('/api/decks', {
      method: 'POST',
      body: JSON.stringify({ name, format, description }),
    });
    closeDeckCreateModal();
    document.getElementById('create-deck-name-input').value = '';
    document.getElementById('create-deck-desc-input').value = '';
    loadNavStats();
    // Open the new empty deck and start building from the collection
    await openDeck(deck.id, { edit: true });
  } catch (err) {
    alert('Could not create deck: ' + err.message);
  }
}

function openDeckEditModal() {
  if (!currentDeck) return;
  const modal = document.getElementById('deck-edit-modal');
  document.getElementById('edit-deck-name-input').value = currentDeck.name || '';
  const fmtSel = document.getElementById('edit-deck-format-select');
  const rawFormat = (currentDeck.format || '').trim();
  // Empty or numeric formats (Archidekt format IDs) are shown as Commander.
  const curFormat = (!rawFormat || /^\d+$/.test(rawFormat)) ? 'Commander' : rawFormat;
  // Preserve unknown formats by adding an option on the fly
  if (curFormat && !Array.from(fmtSel.options).some(o => o.value === curFormat)) {
    const opt = document.createElement('option');
    opt.value = curFormat;
    opt.textContent = curFormat;
    fmtSel.appendChild(opt);
  }
  fmtSel.value = curFormat || 'Commander';
  document.getElementById('edit-deck-desc-input').value = currentDeck.description || '';
  modal.classList.remove('hidden');
}

function closeDeckEditModal() {
  document.getElementById('deck-edit-modal')?.classList.add('hidden');
}

async function saveDeckEdit(e) {
  e.preventDefault();
  if (!currentDeckId) return;
  const name = document.getElementById('edit-deck-name-input').value.trim();
  const format = (document.getElementById('edit-deck-format-select').value || '').trim() || 'Commander';
  const description = document.getElementById('edit-deck-desc-input').value;
  if (!name) { alert('Deck name is required.'); return; }
  try {
    await apiFetch(`/api/decks/${currentDeckId}`, {
      method: 'PUT',
      body: JSON.stringify({ name, format, description }),
    });
    closeDeckEditModal();
    await refreshDeck();
  } catch (err) {
    alert('Could not save deck: ' + err.message);
  }
}

// ── Deck list ─────────────────────────────────────────────────────────────────
async function loadDeckList() {
  const list = document.getElementById('deck-list');
  const count = document.getElementById('deck-count');
  const request = ++deckListRequest;
  loadSharing();
  loadReuseOrder();

  try {
    const decks = await apiFetch('/api/decks');
    if (request !== deckListRequest) return;   // a newer request superseded this one
    count.textContent = `${decks.length} deck${decks.length !== 1 ? 's' : ''}`;

    if (decks.length === 0) {
      list.innerHTML = `<div class="empty-state" style="grid-column:1/-1">
        <span class="empty-icon">🗂️</span>
        No decks yet. <a href="/import">Import a decklist</a> to get started.
      </div>`;
      return;
    }

    list.innerHTML = decks.map(deck => {
      const total = (deck.total_cards ?? deck.card_count ?? 0).toLocaleString();
      const unique = (deck.unique_cards ?? 0).toLocaleString();
      const check = expectedDeckSize(deck.format, deck.total_cards ?? deck.card_count ?? 0);
      const warn = check.warning;
      const sizeBadge = check.expected === null
        ? ''
        : warn
          ? `<span class="badge badge-size-warning" title="${escHtml(warn)}">⚠️ ${deck.total_cards ?? deck.card_count}/${check.expected}</span>`
          : `<span class="badge badge-qty" title="Deck size matches expected ${check.expected}">✓ ${deck.total_cards ?? deck.card_count}/${check.expected}</span>`;
      const displayFormat = (deck.format || '').trim();
      const safeFormat = (!displayFormat || /^\d+$/.test(displayFormat)) ? 'Commander' : displayFormat;
      return `
        <div class="deck-card" data-id="${deck.id}">
          <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:0.5rem;">
            <div class="deck-card-name">${escHtml(deck.name)}</div>
            ${sizeBadge}
          </div>
          <span class="format-badge" style="margin-left:0;">${escHtml(safeFormat)}</span>
          <div class="deck-card-count">${total} cards (${unique} unique)${warn ? `<div style="color:var(--warning);font-size:0.78rem;margin-top:0.3rem;" title="${escHtml(warn)}">⚠️ ${escHtml(warn)}</div>` : ''}</div>
        </div>
      `;
    }).join('');

    list.querySelectorAll('.deck-card').forEach(card => {
      card.addEventListener('click', () => openDeck(card.dataset.id));
    });

  } catch (e) {
    if (request !== deckListRequest) return;
    list.innerHTML = `<div class="empty-state">Error loading decks: ${escHtml(e.message)}</div>`;
  }
}

// ── Opening and loading a deck ────────────────────────────────────────────────
/** Open a deck to view it, or straight in Edit Deck with ``{edit: true}``. */
async function openDeck(deckId, opts = {}) {
  currentDeckId = Number(deckId);
  currentDeck = null;
  reloadMessage = '';
  document.getElementById('decks-page-header').classList.add('hidden');
  document.getElementById('deck-list').classList.add('hidden');
  document.getElementById('sharing-panel').classList.add('hidden');
  document.getElementById('reuse-panel').classList.add('hidden');
  document.getElementById('deck-panel').classList.add('hidden');
  document.getElementById('deck-loading').classList.remove('hidden');
  document.getElementById('finder-search').value = '';
  searchOptions = newSearchOptions();
  document.getElementById('finder-legal-only').checked = true;
  document.getElementById('finder-category').value = '';
  document.getElementById('finder-slot').value = 'mainboard';
  document.getElementById('finder-qty').value = '1';
  setEditing(!!opts.edit);
  window.scrollTo(0, 0);
  await refreshDeck();
  if (opts.edit && currentDeck && !phoneLayout.matches) document.getElementById('finder-search').focus();
}

/** Load the open deck again and redraw it. Every edit ends here, because row ids can change. */
async function refreshDeck() {
  const reload = loadOpenDeck();
  deckReload = reload;
  await reload;
  if (deckReload === reload) deckReload = null;
}

/** Wait for reloads, including one that started later. */
async function reloadsDone() {
  while (deckReload) await deckReload;
}

async function loadOpenDeck() {
  const request = ++deckRequest;
  let deck;
  try {
    deck = await apiFetch(`/api/decks/${currentDeckId}`);
  } catch (err) {
    if (request !== deckRequest) return;
    if (err.status === 404) {
      closeDeckPanel();
      alert('That deck no longer exists.');
    } else if (currentDeck) {
      deckOutdated = true;
      reloadMessage = `Could not reload the deck: ${err.message}`;
      renderMessages();
    } else {
      closeDeckPanel();
      alert(`Could not open the deck: ${err.message}`);
    }
    return;
  }
  if (request !== deckRequest) return;

  const firstLoad = currentDeck === null;
  currentDeck = deck;
  deckOutdated = false;
  reloadMessage = '';
  edits.forEach(edit => { edit.drawn = edit.settled; });   // this deck includes them
  if (replacing && !replacingRow()) replacing = null;
  if (firstLoad) finderTab = defaultFinderTab();
  document.getElementById('deck-loading').classList.add('hidden');
  document.getElementById('deck-panel').classList.remove('hidden');
  renderDeck();
  renderFinder();
  renderMessages();
  refreshFinder();
}

function closeDeckPanel() {
  deckRequest++;   // drop a deck that is still loading
  reloadMessage = '';
  setEditing(false);
  currentDeckId = null;
  currentDeck = null;
  document.getElementById('deck-loading').classList.add('hidden');
  document.getElementById('deck-panel').classList.add('hidden');
  document.getElementById('decks-page-header').classList.remove('hidden');
  document.getElementById('deck-list').classList.remove('hidden');
  loadDeckList();
}

function setEditing(on) {
  editing = on;
  pickingCommander = false;
  replacing = null;
  selectedPrinting = {};
  finderCards = null;
  finderEmptyHtml = '';
  finderRequest++;
  closeFinderSheet();
  clearMessages();
  document.getElementById('deck-panel').classList.toggle('editing', on);
  document.querySelectorAll('#deck-panel [data-mode]').forEach(el => {
    el.classList.toggle('hidden', (el.dataset.mode === 'edit') !== on);
  });
  if (!currentDeck) return;
  finderTab = defaultFinderTab();
  renderDeck();
  renderFinder();
  refreshFinder();
  document.getElementById(on ? 'btn-edit-done' : 'btn-edit-deck').focus({ preventScroll: true });
}

// ── Drawing the deck ──────────────────────────────────────────────────────────
/**
 * What identifies a row over reloads. The id does not: a changed row gets a new
 * one, and an old id can go to another row. A deck has one row per slot.
 */
function targetOf(row) {
  const { name, scryfall_id, foil, is_commander, is_sideboard } = row;
  return { name, scryfall_id, foil: !!foil, is_commander: !!is_commander, is_sideboard: !!is_sideboard };
}

function isTarget(target, row) {
  const other = targetOf(row);
  return Object.keys(other).every(key => target[key] === other[key]);
}

function findRow(target, cards = currentDeck?.cards) {
  return cards?.find(c => isTarget(target, c));
}

/** The waiting edits of a row in the open deck, optionally of one kind. */
function editsOf(row, kind) {
  return edits.filter(e => !e.drawn && e.deckId === currentDeckId && e.target && isTarget(e.target, row)
    && (!kind || e.kind === kind));
}

/** The copies of a row once its waiting edits are done. 0 when it is being removed. */
function shownQuantity(row) {
  if (editsOf(row, 'remove').length) return 0;
  return Math.max(0, editsOf(row, 'quantity').reduce((sum, e) => sum + e.delta, row.quantity || 1));
}

function renderDeck() {
  const deck = currentDeck;
  const raw = (deck.format || '').trim();
  document.getElementById('deck-panel-name').textContent = deck.name;
  document.getElementById('deck-panel-format').textContent = (!raw || /^\d+$/.test(raw)) ? 'Commander' : raw;
  document.getElementById('deck-panel-desc').textContent = deck.description || '';

  // Deck size = commander + mainboard; the sideboard is counted separately
  const inDeck = deck.cards.filter(c => !c.is_sideboard);
  const total = sumCopies(inDeck);
  const side = sumCopies(deck.cards.filter(c => c.is_sideboard));
  const unique = new Set(inDeck.map(c => c.name)).size;
  document.getElementById('deck-panel-counts').textContent =
    `${total} cards (${unique} unique)${side ? ` + ${side} sideboard` : ''}`;

  const check = expectedDeckSize(deck.format, total);
  showMessage('deck-size-warning', check.warning);
  const size = document.getElementById('deck-edit-size');
  size.textContent = `${total}/${check.expected}`;
  size.title = check.warning || 'The deck is the right size';
  size.className = `badge ${check.ok ? 'badge-qty' : 'badge-size-warning'}`;

  renderCommanderInfo();
  renderDeckCards();
}

/** The commander's colours, or a prompt to choose one of the deck's legendary creatures. */
function renderCommanderInfo() {
  const deck = currentDeck;
  const commanders = deck.cards.filter(c => c.is_commander);
  const banner = document.getElementById('deck-identity-banner');
  const prompt = document.getElementById('deck-commander-prompt');
  const needsCommander = isCommanderDeck(deck) && !commanders.length;

  banner.classList.toggle('hidden', !isCommanderDeck(deck) || needsCommander);
  prompt.classList.toggle('hidden', !needsCommander);
  if (!needsCommander) {
    pickingCommander = false;
    const identity = deck.commander_color_identity || [];
    banner.innerHTML = `<span class="badge badge-sorting" title="Commander colour identity restricts the 99">🎨 Commander identity: ${_identitySymbols(identity)} <span class="deck-identity-names">${escHtml(_identityLabel(identity))} (${escHtml(commanders.map(c => c.name).join(' + '))})</span></span>`;
    return;
  }

  const intro = '<span>This deck has no commander yet.</span>';
  if (!editing || !pickingCommander) {
    prompt.innerHTML = `${intro} <button class="btn btn-primary btn-sm" data-pick="open">👑 Set commander</button>`;
    return;
  }
  // The front face counts: a creature that turns into a legend can't be a commander
  const legends = deck.cards
    .filter(c => /Legendary.*Creature/.test((c.type_line || '').split(' // ')[0]))
    .sort((a, b) => a.name.localeCompare(b.name));
  const choosing = legends.some(c => editsOf(c, 'commander').length);   // one choice at a time
  prompt.innerHTML = legends.length
    ? `<span>Choose the commander from this deck's legendary creatures:</span>
       <div class="commander-choices">${legends.map(c => {
         const busy = editsOf(c, 'commander').length > 0;
         return `<button class="btn btn-ghost btn-sm ${busy ? 'is-busy' : ''}" data-pick="${c.id}" aria-busy="${busy}" ${choosing && !busy ? 'disabled' : ''}>👑 ${escHtml(c.name)}</button>`;
       }).join('')}</div>`
    : `<span>This deck has no legendary creatures yet.</span>
       <button class="btn btn-primary btn-sm" data-pick="find">Find one in your collection</button>`;
}

function onCommanderPromptClick(e) {
  const pick = e.target.closest('[data-pick]')?.dataset.pick;
  if (!pick || isRepeatClick(e)) return;
  if (pick === 'open') {
    if (!editing) setEditing(true);
    pickingCommander = true;
    renderCommanderInfo();
    document.querySelector('#deck-commander-prompt [data-pick]')?.focus({ preventScroll: true });
  } else if (pick === 'find') {
    document.getElementById('finder-slot').value = 'commander';
    finderTab = 'search';
    openFinderSheet();
    renderFinder();
    refreshFinder({ reset: true });
    if (!phoneLayout.matches) document.getElementById('finder-search').focus();
  } else {
    const row = currentDeck.cards.find(c => c.id === Number(pick));
    if (row) moveRow(row, 'commander', { is_commander: true, is_sideboard: false });
  }
}

function renderDeckCards() {
  const container = document.getElementById('deck-panel-cards');
  const cards = currentDeck.cards;
  const focus = deckFocus(container);
  const scrollY = window.scrollY;

  const html = [
    ['Commander', cards.filter(c => c.is_commander)],
    ['Mainboard', cards.filter(c => !c.is_commander && !c.is_sideboard)],
    ['Sideboard', cards.filter(c => c.is_sideboard)],
  ].map(([title, section]) => renderSection(title, section)).join('');
  replaceHtml(container, html
    || `<div class="empty-state">No cards in this deck yet.${editing ? '' : ' Press Edit Deck to add cards you own.'}</div>`);

  if (focus) restoreDeckFocus(container, focus);
  window.scrollTo(0, scrollY);
}

function renderSection(title, section) {
  if (!section.length) return '';
  const byType = {};
  section.forEach(c => {
    const type = primaryType(c.type_line || '');
    (byType[type] = byType[type] || []).push(c);
  });

  let html = `<div><div class="deck-section-title">${title} (${sumCopies(section)} card${sumCopies(section) === 1 ? '' : 's'} • ${new Set(section.map(c => c.name)).size} unique)</div>`;
  for (const [type, typeCards] of Object.entries(byType).sort()) {
    html += `<div class="deck-section-title deck-type-title">${type} (${sumCopies(typeCards)})</div>`;
    const byName = new Map();
    typeCards.forEach(c => byName.set(c.name, [...(byName.get(c.name) || []), c]));
    // In name order, so that a row whose id changed stays where it was
    for (const name of [...byName.keys()].sort((a, b) => a.localeCompare(b))) {
      const rows = byName.get(name);
      if (rows.length === 1) {
        html += renderRow(rows[0], false);
        continue;
      }
      rows.sort(byPrinting);
      html += `<div class="deck-card-group">
        <div class="deck-card-group-title">${escHtml(name)} (${sumCopies(rows)})</div>
        ${rows.map(c => renderRow(c, true)).join('')}
      </div>`;
    }
  }
  return html + '</div>';
}

/** The owned printing a row uses, or undefined when it is no longer owned. */
function ownedPrinting(row) {
  return row.printings.find(p => p.scryfall_id === row.scryfall_id && p.foil === row.foil);
}

function renderRow(c, grouped) {
  const owned = ownedPrinting(c);
  const label = shortPrintingLabel(c);
  // Under a heading with the card's name, the set tells the rows apart
  const title = grouped ? (owned?.set_name || label) : c.name;
  const isReplacing = replacing && isTarget(replacing, c);
  const quantity = shownQuantity(c);
  return `
    <div class="deck-card-row ${isReplacing ? 'is-replacing' : ''} ${quantity ? '' : 'is-removing'}" data-id="${c.id}" data-name="${escHtml(c.name)}">
      <button class="deck-card-row-info" data-act="details" title="Show card details" aria-label="${escHtml(`${c.name}, ${label}: show details`)}">
        ${thumbHtml(c, c.image_uri)}
        <span class="deck-card-row-text">
          <span class="deck-card-row-name">${escHtml(title)}</span>
          <span class="deck-card-row-type">${c.mana_cost ? formatManaCost(c.mana_cost) : ''} ${escHtml(c.type_line || '')}</span>
        </span>
      </button>
      ${c.legal ? '' : '<span class="badge badge-size-warning" title="Outside the commander\'s colour identity">Off colour</span>'}
      ${editing ? renderRowControls(c, label, owned, quantity) : `
        <span class="deck-card-printing">${escHtml(label)}</span>
        <span class="deck-card-row-qty">×${quantity || c.quantity || 1}</span>`}
    </div>`;
}

function renderRowControls(c, label, owned, quantity) {
  const button = (act, symbol, text, cls, extra = '') => {
    const busy = editsOf(c, act).length > 0;
    return `<button class="${cls} ${busy ? 'is-busy' : ''}" data-act="${act}" title="${escHtml(text)}" aria-label="${escHtml(`${text}: ${c.name}, ${label}`)}" aria-busy="${busy}" ${extra}>${symbol}</button>`;
  };
  const isReplacing = replacing && isTarget(replacing, c);
  const changing = editsOf(c, 'printing').at(-1);
  const single = isCommanderDeck(currentDeck) && !c.allows_many;

  // Also with a single owned printing, when the row uses one that isn't owned
  const shown = c.printings.find(p => p.id === changing?.cardId) || c;
  const printing = c.printings.some(p => p !== owned)
    ? printingButton('data-act="printing"', c.name, shortPrintingLabel(shown), !!changing)
    : `<span class="deck-card-printing">${escHtml(label)}</span>`;

  // Every copy of this printing I own is in the deck, in this row or another section
  // Old rows may not say which printing they are: any copy of the card will do.
  const full = owned ? usedHere(owned) + quantity - (c.quantity || 1) >= owned.quantity
    : !!c.scryfall_id || quantity >= c.total_owned;
  const plusText = single ? 'A Commander deck can only have one'
    : !full ? 'Add one'
    : owned ? `You own ${owned.quantity} of this printing. Use ⇄ or Find a card for another` : "You don't own this printing";
  const counting = editsOf(c, 'quantity').length > 0;
  return `
    ${printing}
    <div class="deck-card-controls">
      <div class="deck-qty-controls ${counting ? 'is-busy' : ''}" aria-busy="${counting}">
        ${button('minus', '−', 'Remove one', 'btn-qty-minus')}
        <span class="deck-card-row-qty">×${quantity || c.quantity || 1}</span>
        ${button('plus', '+', plusText, 'btn-qty-plus', single || full ? 'disabled' : '')}
      </div>
      ${button('commander', '👑', c.is_commander ? 'Move to mainboard' : 'Make commander', `btn-role-toggle ${c.is_commander ? 'active' : ''}`)}
      ${button('sideboard', '📦', c.is_sideboard ? 'Move to mainboard' : 'Move to sideboard', `btn-role-toggle ${c.is_sideboard ? 'active' : ''}`)}
      ${button('replace', '⇄', 'Replace', `btn-role-toggle ${isReplacing ? 'active' : ''}`)}
      ${button('remove', '✕', 'Remove from deck', 'btn-card-delete')}
    </div>`;
}

/** Shows the printing in use and opens the window with pictures of the others. */
function printingButton(attrs, name, label, busy = false) {
  return `<button class="btn btn-ghost btn-sm deck-printing-button ${busy ? 'is-busy' : ''}" ${attrs} title="Choose a printing" aria-label="${escHtml(`Printing of ${name}: ${label}`)}" aria-haspopup="dialog" aria-busy="${busy}">${escHtml(label)} ▾</button>`;
}

/** Which control has the keyboard focus, so that a redraw can give it back. */
function deckFocus(container) {
  const control = document.activeElement?.closest('[data-act]');
  const rowEl = control?.closest('.deck-card-row');
  if (!rowEl || !container.contains(rowEl)) return null;
  const index = [...container.querySelectorAll('.deck-card-row')].indexOf(rowEl);
  return { act: control.dataset.act, id: Number(rowEl.dataset.id), name: rowEl.dataset.name, index };
}

function restoreDeckFocus(container, focus) {
  const rows = [...container.querySelectorAll('.deck-card-row')];
  // A new printing or section gives the card a new id. After a removal the keyboard
  // carries on with the next card; a mouse needs no focus there.
  const removed = focus.act === 'remove' || focus.act === 'minus';
  const rowEl = rows.find(r => Number(r.dataset.id) === focus.id)
    || (removed ? null : rows.find(r => r.dataset.name === focus.name))
    || (keyboardClick ? rows[Math.min(focus.index, rows.length - 1)] : null);
  const control = rowEl?.querySelector(`[data-act="${focus.act}"]`) || rowEl?.querySelector('[data-act="details"]');
  control?.focus({ preventScroll: true });
}

// ── Editing ───────────────────────────────────────────────────────────────────
/**
 * Put a change to the open deck in the queue. Edits run one at a time, in click
 * order, each after the deck was loaded again for the one before.
 *
 * ``edit`` has:
 * - ``send(row)``: makes the request and returns its answer, or null if nothing is left to do
 * - ``target``: the row it is about, if any. ``send`` gets that row as it is by then.
 * - ``kind``: the control to show as busy, for a row
 * - ``cardName``: the finder card to show as busy, for an add or a swap
 * - ``deckId``: only for an undo, which can be about a deck that isn't open
 * - ``onSuccess``, and ``quiet`` to leave the error to the caller
 *
 * The queue adds ``running``, ``settled`` once the answer is in, and ``drawn``
 * once the page shows the result, so that the edit no longer counts as waiting.
 *
 * Resolves with the error, or null when it worked.
 */
function queueEdit(edit) {
  clearMessages();
  edit.deckId ??= currentDeckId;
  edit.deckName = currentDeck?.name;
  const finished = new Promise(resolve => { edit.finish = resolve; });
  edits.push(edit);
  redrawEdits();
  if (edits.length === 1) runEdits();
  return finished;
}

async function runEdits() {
  while (edits.length) {
    const edit = edits[0];
    edit.running = true;
    const error = await runEdit(edit).catch(err => {   // a bug must not stop the queue
      console.error(err);
      return err;
    });
    edits = edits.filter(e => e !== edit);
    redrawEdits();   // the reload did this already, unless it failed
    edit.finish(error);
  }
  if (currentDeckId === null) loadDeckList();
}

async function runEdit(edit) {
  let cards;
  let row;
  let answer;
  let error = null;
  try {
    if (edit.target) {
      cards = await deckRows(edit.deckId);
      row = findRow(edit.target, cards);
      if (!row) throw new Error(`“${edit.target.name}” had already changed, so that edit was skipped.`);
    }
    answer = await edit.send(row);
  } catch (err) {
    error = err;
    // The server's text says to reload, but that happens below
    if (err.code === 'stale') err.message = `The deck had changed, so the edit of “${row.name}” was skipped. Check the deck and try again.`;
  }

  edit.settled = true;
  if (error) {
    edit.drawn = true;   // the row goes back to how it was
    if (!edit.quiet) {
      const elsewhere = currentDeckId === edit.deckId ? '' : `${edit.deckName}: `;
      // With several edits in the queue, the message has to say which one failed
      const names = [edit.cardName, edit.target?.name].filter(Boolean);
      const text = names.some(n => error.message.includes(n)) ? error.message : `“${names[0]}”: ${error.message}`;
      // A deck that had changed is news about the deck, not about the finder
      const deckChanged = error.code === 'stale' || (edit.target && !row);
      addMessage(elsewhere + text, !elsewhere && !!edit.cardName && !deckChanged);
    }
  } else {
    const deltas = answer?.change?.deltas || [];
    if (deltas.length) window.UndoToasts?.push(answer.change);
    edit.onSuccess?.();
    if (row) followRow(edit, row, cards, deltas);
  }
  if (currentDeckId === edit.deckId && !edit.deletesDeck) {
    await refreshDeck();
    await reloadsDone();
  }
  return error;
}

/** The rows of a deck as they are now, also when another deck is open. */
async function deckRows(deckId) {
  if (deckId === currentDeckId) await reloadsDone();
  if (deckId === currentDeckId && currentDeck && !deckOutdated) return currentDeck.cards;
  try {
    return (await apiFetch(`/api/decks/${deckId}`)).cards;
  } catch (err) {
    throw err.status === 404 ? new Error('That deck no longer exists.') : err;
  }
}

/**
 * After a move or a new printing, point what was waiting for the row at its new
 * slot. Only when the whole row went to one slot that was empty before: copies
 * that stayed behind or were there already are not what the waiting click meant.
 * ``cards`` is the deck as it was before the edit.
 */
function followRow(edit, row, cards, deltas) {
  const copies = row.quantity || 1;
  const lost = deltas.find(d => isTarget(d, row));
  const gained = deltas.filter(d => d.name === row.name && d.qty > 0);
  if (lost?.qty !== -copies || gained.length !== 1 || gained[0].qty !== copies || findRow(gained[0], cards)) return;
  const next = targetOf(gained[0]);
  edits.forEach(e => {
    if (e !== edit && e.deckId === edit.deckId && e.target && isTarget(e.target, row)) e.target = next;
  });
  if (currentDeckId !== edit.deckId) return;
  if (replacing && isTarget(replacing, row)) replacing = next;
  if (printingTarget && isTarget(printingTarget, row)) printingTarget = next;
}

/** Show which controls wait for an edit. */
function redrawEdits() {
  if (!currentDeck) return;
  renderCommanderInfo();
  renderDeckCards();
  if (editing) renderFinderResults();
}

/**
 * A request about one row, as the deck was last loaded. ``expect`` lets the
 * server refuse it if the deck has changed since then.
 */
function rowRequest(row, method, body = {}, path = '') {
  return apiFetch(`/api/decks/${row.deck_id}/cards/${row.id}${path}`,
    { method, body: JSON.stringify({ expect: { ...targetOf(row), quantity: row.quantity || 1 }, ...body }) });
}

function onDeckClick(e) {
  const control = e.target.closest('button[data-act]');
  const rowEl = control?.closest('.deck-card-row');
  if (!rowEl) return;
  const { act } = control.dataset;
  const row = currentDeck.cards.find(c => c.id === Number(rowEl.dataset.id));
  // − and + may be pressed quickly in a row, anything else counts once
  const key = act === 'minus' || act === 'plus' ? `qty:${rowEl.dataset.id}` : null;
  if (!row || isRepeatClick(e, key)) return;
  keyboardClick = e.detail === 0;

  if (act === 'details') { openDeckCardDetails(row.scryfall_id); return; }
  // Already being removed, or this very button is waiting: it shows as busy
  if (!shownQuantity(row) || editsOf(row, act).length) return;
  if (act === 'plus') changeQuantity(row, 1);
  else if (act === 'minus') changeQuantity(row, -1);
  else if (act === 'remove') queueEdit({ kind: 'remove', target: targetOf(row), send: r => rowRequest(r, 'DELETE') });
  else if (act === 'commander') moveRow(row, act, { is_commander: !row.is_commander, is_sideboard: false });
  else if (act === 'sideboard') moveRow(row, act, { is_sideboard: !row.is_sideboard, is_commander: false });
  else if (act === 'replace') setReplacing(replacing && isTarget(replacing, row) ? null : row);
  else if (act === 'printing') openRowPrintings(row);
}

/** Quick clicks add up to one request, unless another edit was clicked in between. */
function changeQuantity(row, delta) {
  const last = edits.at(-1);
  if (last && last.kind === 'quantity' && !last.running && last.deckId === currentDeckId && isTarget(last.target, row)) {
    last.delta += delta;
    renderDeckCards();
    return;
  }
  const edit = { kind: 'quantity', target: targetOf(row), delta };
  edit.send = r => {
    if (!edit.delta) return null;   // + and − cancelled out
    const quantity = (r.quantity || 1) + edit.delta;
    return quantity > 0 ? rowRequest(r, 'PUT', { quantity }) : rowRequest(r, 'DELETE');
  };
  queueEdit(edit);
}

function moveRow(row, kind, section) {
  queueEdit({ kind, target: targetOf(row), send: r => rowRequest(r, 'PUT', section) });
}

/** Show the owned printings of a row, to switch some or all of its copies. ``focus`` runs when it closes. */
function openRowPrintings(row, focus) {
  const owned = ownedPrinting(row);
  printingTarget = targetOf(row);
  openPrintingPicker({
    name: row.name, printings: row.printings, currentId: owned?.id, currentText: 'Current', max: shownQuantity(row),
    note: owned ? '' : `The deck uses ${shortPrintingLabel(row)}, which you don't own.`,
    onPick: pickRowPrinting,
    onClose: () => {
      const id = findRow(printingTarget)?.id;
      printingTarget = null;
      if (focus) focus();
      else document.querySelector(`#deck-panel-cards [data-id="${id}"] [data-act="printing"]`)?.focus({ preventScroll: true });
    },
  });
}

/** The deck may have changed since the window opened, so this looks at the row as it is now. */
function pickRowPrinting(cardId, countText) {
  const row = findRow(printingTarget);
  const available = row ? shownQuantity(row) : 0;
  if (!available) return 'This card is no longer in the deck.';
  if (cardId === ownedPrinting(row)?.id) return '';
  const count = available > 1 ? parseCount(countText, available) : 1;
  if (count === null) return countProblem(available);
  const problem = roomProblem(row.printings.find(p => p.id === cardId), count);
  if (problem) return problem;
  changePrinting(row, cardId, count);
  return '';
}

function onDeckKeydown(e) {
  // A held key would press the button again on every repeat
  if (e.repeat && e.key === 'Enter' && e.target.closest('button')) { e.preventDefault(); return; }
}

/** The number typed in a "how many" box, or null if it can't be used. */
function parseCount(value, available) {
  const count = Number(value);
  return Number.isInteger(count) && count >= 1 && count <= available ? count : null;
}

function countProblem(available) {
  return `Choose between 1 and ${available} copies.`;
}

/** The number in one of the finder's boxes, or null after showing why it can't be used. */
function readFinderCount(value, available) {
  const count = parseCount(value, available);
  if (count === null) {
    clearMessages();
    addMessage(countProblem(available), true);
  }
  return count;
}

function changePrinting(row, cardId, count) {
  queueEdit({
    kind: 'printing', target: targetOf(row), cardId,
    send: r => rowRequest(r, 'PUT', { collection_card_id: cardId, count }),
  });
}

// ── Card details ──────────────────────────────────────────────────────────────
let detailsRequest = 0;

async function openDeckCardDetails(scryfallId) {
  if (!scryfallId) return;
  const request = ++detailsRequest;
  openModal();
  modalInner.innerHTML = '<div class="modal-loading">Loading card details…</div>';
  try {
    const sc = await apiFetch(`/api/scryfall/card/${scryfallId}`);
    if (request !== detailsRequest || modal.classList.contains('hidden')) return;
    renderCardModal({
      scryfall_id: scryfallId,
      name:        sc.name,
      type_line:   sc.type_line,
      mana_cost:   sc.mana_cost || sc.card_faces?.[0]?.mana_cost || '',
      oracle_text: sc.oracle_text || sc.card_faces?.map(f => f.oracle_text).join('\n//\n') || '',
      rarity:      sc.rarity,
      set_name:    sc.set_name,
      set_code:    (sc.set || '').toUpperCase(),
      cmc:         sc.cmc,
      image_uri:   sc.image_uris?.normal || sc.card_faces?.[0]?.image_uris?.normal || '',
      image_uri_back: sc.card_faces?.[1]?.image_uris?.normal || '',
    }, sc);
  } catch (e) {
    if (request !== detailsRequest) return;
    modalInner.innerHTML = `<div class="modal-loading">Could not load card: ${escHtml(e.message)}</div>`;
  }
}

// ── Finder ────────────────────────────────────────────────────────────────────
function initFinder(onClick) {
  onClick('btn-add-card', () => { openFinderSheet(); refreshFinder(); });
  onClick('finder-close', closeFinder);
  onClick('finder-fill', fillEmptySlots);
  onClick('finder-replacing-cancel', () => setReplacing(null));
  // The click that enters the box selects its number, so that typing replaces it
  const count = document.getElementById('finder-count');
  let entering = false;
  count.addEventListener('mousedown', () => { entering = document.activeElement !== count; });
  count.addEventListener('click', () => {
    if (entering) count.select();
    entering = false;
  });
  document.getElementById('deck-finder').addEventListener('keydown', (e) => {
    // Escape closes the card details first, when they are open over the finder
    if (e.key === 'Escape' && phoneLayout.matches && modal.classList.contains('hidden')) closeFinder();
    if (e.repeat && e.key === 'Enter' && e.target.closest('button')) e.preventDefault();
  });

  document.querySelectorAll('[data-finder-tab]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (finderTab === btn.dataset.finderTab) return;
      finderTab = btn.dataset.finderTab;
      finderCards = null;
      clearMessages();
      renderFinder();
      refreshFinder({ reset: true });
    });
  });

  const search = document.getElementById('finder-search');
  search.addEventListener('input', () => {
    clearTimeout(finderSearchTimer);
    finderSearchTimer = setTimeout(() => refreshFinder({ reset: true }), 300);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    clearTimeout(finderSearchTimer);
    refreshFinder({ reset: true });
  });
  document.querySelectorAll('[data-search-text], [data-search-color], [data-search-exact]').forEach(btn => {
    btn.addEventListener('click', () => {
      const { searchText, searchColor, searchExact } = btn.dataset;
      if (searchText !== undefined) searchOptions.text = !!searchText;
      if (searchExact !== undefined) searchOptions.exact = !!searchExact;
      if (searchColor) toggleSearchColor(searchColor);
      renderFinder();
      refreshFinder({ reset: true });
    });
  });
  ['finder-slot', 'finder-legal-only', 'finder-sort', 'finder-category'].forEach(id => {
    document.getElementById(id).addEventListener('change', () => { renderFinder(); refreshFinder({ reset: true }); });
  });
  onClick('btn-recs-refresh', () => {
    finderCards = null;
    refreshFinder({ reset: true, force: true });
  });

  const results = document.getElementById('finder-results');
  results.addEventListener('click', onFinderClick);
  // The cards say how several copies are chosen
  ['finder-qty', 'finder-count'].forEach(id => {
    document.getElementById(id).addEventListener('input', renderFinderResults);
  });

  // A card whose heart was just removed stays until the list reloads, so a slip is easy to fix
  document.addEventListener('favourite-changed', (e) => {
    if (finderTab === 'favourites' && e.detail.favourite) refreshFinder();
  });

  // Turning a tablet: a replacement stays in sight, anything else starts closed
  phoneLayout.addEventListener('change', () => {
    document.getElementById('deck-finder').classList.toggle('open', phoneLayout.matches && replacing !== null);
    renderMessages();
    refreshFinder();
  });
}

/** Colourless goes with no other colour. */
function toggleSearchColor(color) {
  const on = searchOptions.colors.includes(color);
  const others = searchOptions.colors.filter(c => c !== color && c !== 'C');
  searchOptions.colors = on ? others : color === 'C' ? ['C'] : [...others, color];
}

/** The commander search is over, and its colours would hide most cards for the deck. */
function endCommanderSearch() {
  searchOptions.colors = [];
}

function defaultFinderTab() {
  return isCommanderDeck(currentDeck) && hasCommander(currentDeck) ? 'recommended' : 'search';
}

function openFinderSheet() {
  const finder = document.getElementById('deck-finder');
  if (!phoneLayout.matches || finder.classList.contains('open')) return;
  finder.classList.add('open');
  renderMessages();
  document.getElementById('finder-close').focus({ preventScroll: true });
}

function closeFinderSheet() {
  document.getElementById('deck-finder').classList.remove('open');
  renderMessages();
}

/** Close the phone sheet, which also ends a replacement. */
function closeFinder() {
  closeFinderSheet();
  if (replacing) setReplacing(null);
  document.getElementById('btn-add-card').focus({ preventScroll: true });
}

function finderOnShow() {
  return editing && currentDeck !== null
    && (!phoneLayout.matches || document.getElementById('deck-finder').classList.contains('open'));
}

function replacingRow() {
  return replacing ? findRow(replacing) : undefined;
}

/** Point the finder at a deck row, or back at adding cards with null. */
function setReplacing(row) {
  replacing = row ? targetOf(row) : null;
  document.getElementById('finder-count').value = '1';
  clearMessages();
  if (row?.is_commander && finderTab === 'recommended') {
    finderTab = 'search';   // recommendations are for the 99
    finderCards = null;
  }
  renderDeckCards();
  if (row) openFinderSheet();
  renderFinder();
  refreshFinder({ reset: true });
}

/** Search every colour: a commander sets the colours itself. */
function choosingCommander() {
  const row = replacingRow();
  return row ? row.is_commander : document.getElementById('finder-slot').value === 'commander';
}

/** The parts of the finder above its results. */
function renderFinder() {
  if (!currentDeck) return;
  if (!isCommanderDeck(currentDeck) && finderTab === 'recommended') finderTab = 'search';
  const show = (id, visible) => document.getElementById(id).classList.toggle('hidden', !visible);
  const row = replacingRow();

  show('finder-replacing', row);
  show('finder-target', !row);
  const slots = emptySlots();
  show('finder-fill', !row && slots > 0);
  document.getElementById('finder-fill').textContent = `Fill ${slots} empty slot${slots === 1 ? '' : 's'}`;
  if (row) {
    document.getElementById('finder-replacing-name').textContent = `Replacing: ${row.name}`;
    const quantity = shownQuantity(row);
    show('finder-count-wrap', quantity > 1);
    document.getElementById('finder-count').max = quantity;
    document.getElementById('finder-count-max').textContent = `of ${quantity}`;
  }

  document.querySelectorAll('[data-finder-tab]').forEach(btn => {
    const active = btn.dataset.finderTab === finderTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
    if (btn.dataset.finderTab === 'recommended') btn.classList.toggle('hidden', !isCommanderDeck(currentDeck));
  });
  show('finder-search-controls', finderTab !== 'recommended');
  const searching = finderTab === 'search';
  show('finder-search', searching);
  show('finder-search-in', searching);
  show('finder-color-controls', searching);
  show('finder-color-match', searchOptions.colors.length && searchOptions.colors[0] !== 'C');
  document.getElementById('finder-search').placeholder = searchOptions.text ? 'Words in the card text…' : 'Card name or type…';
  const press = (attribute, isOn) => document.querySelectorAll(`[${attribute}]`).forEach(btn => {
    btn.setAttribute('aria-pressed', String(isOn(btn.getAttribute(attribute))));
  });
  press('data-search-text', value => searchOptions.text === !!value);
  press('data-search-exact', value => searchOptions.exact === !!value);
  press('data-search-color', value => searchOptions.colors.includes(value));
  show('finder-rec-controls', finderTab === 'recommended');
  show('finder-meta', finderTab === 'recommended');
  show('finder-legal-wrap', isCommanderDeck(currentDeck) && hasCommander(currentDeck) && !choosingCommander());
  renderFinderResults();
}

/**
 * Load the results of the current tab. ``reset`` starts at the top of the list,
 * ``force`` fetches from EDHREC again.
 */
async function refreshFinder({ reset = false, force = false } = {}) {
  if (!finderOnShow()) return;
  const request = ++finderRequest;
  const tab = finderTab;
  const listEl = document.getElementById('finder-results');
  if (!finderCards) {
    finderEmptyHtml = tab === 'search' ? 'Searching your collection…'
      : tab === 'favourites' ? 'Loading your favourites…'
      : force ? 'Refreshing from EDHREC…' : 'Loading EDHREC top cards…';
    renderFinderResults();
  }
  try {
    const results = await (tab === 'recommended' ? fetchRecommendations(force) : fetchSearch(tab === 'favourites'));
    if (request !== finderRequest) return;   // a newer request superseded this one
    finderCards = results.cards;
    finderLimited = !!results.limited;
    finderEmptyHtml = results.emptyHtml;
    if (tab === 'recommended') renderRecommendationInfo(results.data);
  } catch (e) {
    if (request !== finderRequest) return;
    finderCards = null;
    finderEmptyHtml = `<span class="finder-error">${{ search: 'Search failed', recommended: 'Could not load recommendations', favourites: 'Could not load your favourites' }[tab]}: ${escHtml(e.message)}</span>`;
  }
  renderFinderResults();
  if (reset) listEl.scrollTop = 0;
}

function finderParams(params) {
  if (/\bLand\b/.test(replacingRow()?.type_line || '')) params.lands_first = '1';
  return new URLSearchParams(params);
}

async function fetchSearch(favourites = false) {
  const q = favourites ? '' : document.getElementById('finder-search').value.trim();
  const legalOnly = document.getElementById('finder-legal-only').checked && !choosingCommander();
  const params = { q, deck_id: String(currentDeckId) };
  if (!legalOnly) params.all = '1';
  const commanders = !favourites && choosingCommander() && isCommanderDeck(currentDeck);
  const { text, colors, exact } = searchOptions;
  if (favourites) params.favourites = '1';
  else {
    if (text) params.text = '1';
    if (colors.length) params.colors = colors.join(',');
    if (exact) params.exact = '1';
    if (commanders) params.commander = '1';
  }
  const cards = await apiFetch(`/api/collection/search?${finderParams(params)}`);

  const identity = currentDeck?.commander_color_identity;
  const note = legalOnly && isCommanderDeck(currentDeck) && identity
    ? ` (Showing only ${escHtml(_identityLabel(identity))} legal cards for this commander.)` : '';
  const emptyHtml = (favourites ? 'No favourites to show. Press ♡ on a card to add it here.'
    : commanders ? 'None of your cards that can be a commander match.'
    : q && !colors.length ? `No collection cards match "${escHtml(q)}".`
    : q || colors.length ? 'No collection cards match this search.'
    : 'No cards in your collection. Import or add cards first, then build here.') + note;
  const limited = !favourites && !commanders && cards.length >= SEARCH_LIMIT;
  return { cards, emptyHtml, limited };
}

async function fetchRecommendations(force) {
  const params = { sort: document.getElementById('finder-sort').value };
  const category = document.getElementById('finder-category').value;
  if (category) params.category = category;
  if (force) params.refresh = '1';
  const data = await apiFetch(`/api/decks/${currentDeckId}/recommendations?${finderParams(params)}`);
  const emptyHtml = data.error ? escHtml(data.error)
    : data.edhrec_total
      ? 'You already have every owned EDHREC recommendation in this deck (or none of them are in your collection yet).'
      : 'No recommendations found.';
  return { cards: data.cards || [], emptyHtml, data };
}

/** The EDHREC list menu and the line about where the recommendations come from. */
function renderRecommendationInfo(data) {
  const catSel = document.getElementById('finder-category');
  const cats = (data.categories || []).filter(c => c.count > 0);
  catSel.innerHTML = '<option value="">All EDHREC lists</option>' + cats.map(c =>
    `<option value="${escHtml(c.name)}" ${c.name === data.category ? 'selected' : ''}>${escHtml(c.name)} (${c.count})</option>`
  ).join('');

  const parts = [];
  if (data.edhrec_total) parts.push(`You own ${data.owned_matches} of EDHREC's ${data.edhrec_total} suggestions that aren't in this deck`);
  if (data.source_url) parts.push(`<a href="${escHtml(data.source_url)}" target="_blank" rel="noopener">EDHREC ↗</a>`);
  if (data.fetched_at) parts.push(`updated ${new Date(data.fetched_at + 'Z').toLocaleDateString()}`);
  if (data.stale) parts.push('<span class="finder-error">offline — showing cached data</span>');
  document.getElementById('finder-meta').innerHTML = parts.join(' · ');
}

function renderFinderResults() {
  const listEl = document.getElementById('finder-results');
  if (!finderCards?.length) {
    listEl.innerHTML = `<div class="finder-empty">${finderEmptyHtml}</div>`;
    return;
  }
  const scrollTop = listEl.scrollTop;
  const focused = document.activeElement?.closest('#finder-results [data-use]')?.dataset.use;
  replaceHtml(listEl, finderCards.map(renderFinderCard).join('')
    + (finderLimited ? `<div class="finder-limit">Showing the first ${SEARCH_LIMIT} cards. Add a word or a colour to narrow it down.</div>` : ''));
  listEl.scrollTop = scrollTop;
  if (focused !== undefined && keyboardClick) {
    // The card just added may have left the list or lost its button: carry on from there
    const buttons = [...listEl.querySelectorAll('[data-use]')];
    (buttons.find(b => Number(b.dataset.use) >= Number(focused)) || buttons.at(-1))?.focus({ preventScroll: true });
  }
}

/** The add or swap of this card that is waiting in the open deck. */
function finderEdit(cardName) {
  return edits.find(e => !e.drawn && e.deckId === currentDeckId && e.cardName === cardName);
}

/** Cards missing from the deck for its format, as far as the quantity box allows. */
function emptySlots() {
  return Math.min(99, Math.max(0, (currentDeck.expected_size || 0) - (currentDeck.total_cards || 0)));
}

/** Set the number to add. The Add button of a card then uses it. */
function fillEmptySlots() {
  document.getElementById('finder-qty').value = String(emptySlots());
  renderFinderResults();
}

/** The number in the finder's box that is on show: copies to add, or to replace. */
function finderCopies() {
  return Number(document.getElementById(replacing ? 'finder-count' : 'finder-qty').value);
}

/** For several copies: start with the printing I chose, or with those other decks use. The server fills up the rest. */
function finderFill(name, count) {
  if (!(count > 1)) return undefined;
  return selectedPrinting[name] == null ? 'shared' : 'chosen';
}

/** The deck's row of a finder card that can't be added again, or undefined. */
function takenRow(r) {
  return isCommanderDeck(currentDeck) && !r.allows_many ? currentDeck.cards.find(c => c.name === r.name) : undefined;
}

/** Whether using this printing means sharing it with another deck. HTML. */
function printingUse(p) {
  const others = printingDecks(p, true);
  const spare = sparePrintings(p);
  if (!others) return spare > 0 ? 'This printing is free' : '';
  return `This printing is in ${others}${spare > 0 ? ` (${spare} spare)` : ''}`;
}

function renderFinderCard(r, idx) {
  const row = takenRow(r);
  const taken = !!row || (r.in_deck > 0 && isCommanderDeck(currentDeck) && !r.allows_many);
  // A card in the deck shows the printing it has there, and its menu changes that one
  const changing = row && editsOf(row, 'printing').at(-1);
  const printing = row ? (row.printings.find(p => p.id === changing?.cardId) || ownedPrinting(row) || row) : _resolveSelectedPrinting(r);
  const label = shortPrintingLabel(printing) + (printing === row ? '' : ` ×${printing.quantity}`);
  const waiting = finderEdit(r.name);
  const many = finderCopies() > 1 && Number.isInteger(finderCopies()) ? ` ${finderCopies()}` : '';
  const verb = (replacing ? 'Swap in' : 'Add') + many;
  const action = waiting ? `<button class="btn btn-primary btn-sm is-busy" data-use="${idx}" aria-busy="true">${waiting.target ? 'Swapping…' : 'Adding…'}</button>`
    : taken ? '<span class="badge badge-qty">In deck</span>'
    : r.printings.every(p => roomHere(p) <= 0) ? '<span class="badge badge-qty" title="This deck has every copy you own">All in deck</span>'
    : `<button class="btn btn-primary btn-sm" data-use="${idx}" aria-label="${escHtml(`${verb} ${r.name}`)}">${verb}</button>`;
  const fill = !taken && r.printings.length > 1 && (r.allows_many || !isCommanderDeck(currentDeck))
    && replacing?.name !== r.name && finderFill(r.name, finderCopies());
  const use = fill ? `Uses several printings if needed: ${fill === 'chosen' ? 'this one first, then those' : 'those'} in your other decks by reuse order, then free ones`
    : r.in_other_decks > 0 && printing !== row ? printingUse(printing) : '';
  const printingHtml = (r.printings.length > 1 || printing === row
    ? printingButton(`data-printing="${idx}"`, r.name, label, !!changing)
    : `<span class="deck-card-printing">${escHtml(label)}</span>`)
    + (use ? `<span class="finder-printing-use">${use}</span>` : '');
  // Every card in the Favourites tab is one
  const favourite = finderTab === 'favourites' ? '' : favouriteLabel(r.name);
  const facts = [`Owned ×${r.total_owned}`];
  if (choosingCommander()) facts.unshift(_identitySymbols(r.color_identity));
  if (r.in_deck > 0 && !taken) facts.push(`In deck ×${r.in_deck}`);
  if (r.in_other_decks > 0) facts.push(`<span class="finder-shared" title="Already used in your other decks">⚡ in ${r.in_other_decks} deck${r.in_other_decks > 1 ? 's' : ''}</span>`);

  return `
    <div class="finder-card">
      <button class="deck-card-row-info" data-details="${idx}" title="Show card details" aria-label="${escHtml(`${r.name}: show details`)}">
        ${thumbHtml(r, printing?.image_uri || r.image_uri)}
        <span class="deck-card-row-text">
          <span class="deck-card-row-name">${escHtml(r.name)}</span>
          <span class="deck-card-row-type">${r.mana_cost ? formatManaCost(r.mana_cost) : ''} ${escHtml(primaryType(r.type_line || ''))}</span>
          <span class="deck-card-row-type">${facts.join(' • ')}</span>
        </span>
      </button>
      ${favouriteButton(r.name)}
      ${action}
      <div class="finder-card-more">${r.matched_text ? `<span class="finder-matched-text">${escHtml(r.matched_text)}</span>` : ''}${favourite}${printingHtml}${r.rank ? renderRecStats(r) : ''}</div>
    </div>`;
}

function renderRecStats(r) {
  const synergy = r.synergy == null ? ''
    : ` · <span class="${r.synergy > 0 ? 'rec-syn-pos' : ''}" title="Synergy: how much more often this card appears with this commander than in other decks of its colours">${r.synergy > 0 ? '+' : ''}${Math.round(r.synergy * 100)}% synergy</span>`;
  const usage = `${r.num_decks.toLocaleString()} of ${r.potential_decks.toLocaleString()} EDHREC decks`;
  const text = `#${r.rank} · ${_fmtPct(r.inclusion)} of decks`;
  return `<span class="rec-stats" title="${usage}">${r.edhrec_url
    ? `<a href="${escHtml(r.edhrec_url)}" target="_blank" rel="noopener">${text}</a>` : text}${synergy}</span>`;
}

/** Choose which owned printing the finder adds or swaps in. */
function openFinderPrintings(card) {
  const focus = () => {
    const idx = (finderCards || []).findIndex(c => c.name === card.name);
    document.querySelector(`#finder-results [data-printing="${idx}"]`)?.focus({ preventScroll: true });
  };
  const row = takenRow(card);
  if (row) {
    if (shownQuantity(row) && !editsOf(row, 'printing').length) openRowPrintings(row, focus);
    return;
  }
  openPrintingPicker({
    name: card.name, printings: card.printings, currentId: _resolveSelectedPrinting(card).id, currentText: 'Selected', max: 1,
    onPick: (id) => {
      const problem = roomProblem(card.printings.find(p => p.id === id), 1);
      if (problem) return problem;
      selectedPrinting[card.name] = id;
      renderFinderResults();
      return '';
    },
    onClose: focus,
  });
}

function onFinderClick(e) {
  const button = e.target.closest('[data-use], [data-details], [data-printing]');
  if (!button || isRepeatClick(e)) return;
  keyboardClick = e.detail === 0;
  const card = finderCards?.[Number(button.dataset.use ?? button.dataset.details ?? button.dataset.printing)];
  if (!card) return;
  if (button.dataset.printing !== undefined) { openFinderPrintings(card); return; }
  const printing = _resolveSelectedPrinting(card);
  if (button.dataset.details !== undefined) openDeckCardDetails((takenRow(card) || printing).scryfall_id);
  else useFinderCard(printing, card.name);
}

/** Add the card to the deck, or swap it in for the card being replaced. */
function useFinderCard(printing, name) {
  if (finderEdit(name)) return;   // its button shows that it is waiting
  if (replacing) {
    const target = replacing;
    const row = replacingRow();
    const available = row ? shownQuantity(row) : 0;
    if (!available) return;   // on its way out: the row is dimmed
    const count = available > 1 ? readFinderCount(document.getElementById('finder-count').value, available) : 1;
    if (count === null) return;
    const fill = finderFill(name, count);
    const edit = { target, cardName: name, send: r => rowRequest(r, 'POST', { collection_card_id: printing.id, count, fill }, '/swap') };
    edit.onSuccess = () => {
      delete selectedPrinting[name];
      // By now another card may be picked for replacing
      if (currentDeckId !== edit.deckId || !replacing || !isTarget(replacing, edit.target)) return;
      if (row.is_commander) endCommanderSearch();
      replacing = null;
      if (phoneLayout.matches) closeFinder();   // back to the deck to see the result
    };
    queueEdit(edit);
    return;
  }

  const qtyEl = document.getElementById('finder-qty');
  const slotEl = document.getElementById('finder-slot');
  const quantity = readFinderCount(qtyEl.value, 99);
  if (quantity === null) return;
  const deckId = currentDeckId;
  const body = {
    name, collection_card_id: printing.id, quantity, fill: finderFill(name, quantity),
    is_commander: slotEl.value === 'commander', is_sideboard: slotEl.value === 'sideboard',
  };
  // The next card is a new choice. One commander is usually enough.
  qtyEl.value = '1';
  if (slotEl.value === 'commander') {
    slotEl.value = 'mainboard';
    endCommanderSearch();
  }
  queueEdit({
    cardName: name, onSuccess: () => { delete selectedPrinting[name]; },
    send: () => apiFetch(`/api/decks/${deckId}/cards`, { method: 'POST', body: JSON.stringify(body) }),
  });
}

// ── Deleting the deck ─────────────────────────────────────────────────────────
function initDeleteDialog(onClick, closeOnBackdrop) {
  onClick('btn-delete-deck', openDeleteDialog);
  document.getElementById('btn-delete-deck').addEventListener('keydown', (e) => {
    if (e.repeat) e.preventDefault();   // the key that closed the dialog may still be down
  });
  onClick('btn-delete-no', closeDeleteDialog);
  onClick('btn-delete-yes', deleteCurrentDeck);
  closeOnBackdrop('deck-delete-modal', closeDeleteDialog);
  // On the document, so that it also works after a click on the dialog's text took the focus
  document.addEventListener('keydown', onDeleteDialogKeydown);
}

let deletingDeck = false;   // the dialog stays until the answer is in

function openDeleteDialog() {
  document.getElementById('deck-delete-name').textContent = currentDeck.name;
  showMessage('deck-delete-message', '');
  document.getElementById('deck-delete-modal').classList.remove('hidden');
  document.getElementById('btn-delete-no').focus();
}

function closeDeleteDialog() {
  if (deletingDeck) return;
  document.getElementById('deck-delete-modal').classList.add('hidden');
  document.getElementById('btn-delete-deck').focus({ preventScroll: true });
}

function onDeleteDialogKeydown(e) {
  if (document.getElementById('deck-delete-modal').classList.contains('hidden')) return;
  const no = document.getElementById('btn-delete-no');
  const yes = document.getElementById('btn-delete-yes');
  if (e.key === 'Tab') {
    e.preventDefault();
    (document.activeElement === no ? yes : no).focus();
  } else if (e.key === 'Escape' || e.key === 'Enter') {
    // Repeats come from holding the key that opened the dialog
    if (!e.repeat && e.key === 'Enter' && document.activeElement === yes) return;   // chosen with Tab
    e.preventDefault();
    if (!e.repeat) closeDeleteDialog();
  }
}

function setDeleting(on) {
  deletingDeck = on;
  ['btn-delete-no', 'btn-delete-yes'].forEach(id => {
    document.getElementById(id).classList.toggle('is-busy', on);
    document.getElementById(id).setAttribute('aria-disabled', String(on));
  });
  document.getElementById('btn-delete-yes').textContent = on ? 'Deleting…' : 'Yes, delete';
}

async function deleteCurrentDeck() {
  if (deletingDeck) return;
  const deckId = currentDeckId;
  setDeleting(true);
  showMessage('deck-delete-message', '');
  // In the queue, so that edits still waiting don't run on a deleted deck
  const error = await queueEdit({
    quiet: true, deletesDeck: true,
    send: () => apiFetch(`/api/decks/${deckId}`, { method: 'DELETE' })
      .catch(err => { if (err.status !== 404) throw err; }),   // 404: already deleted in another tab
  });
  setDeleting(false);
  if (error) {
    showMessage('deck-delete-message', `Could not delete the deck: ${error.message}`);
    return;
  }
  window.UndoToasts?.dropDeck(deckId);
  document.getElementById('deck-delete-modal').classList.add('hidden');
  closeDeckPanel();
  loadNavStats();
}
