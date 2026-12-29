/**
 * Favourite cards: the ♥ buttons on every page. A favourite is a card name, so it
 * covers every printing. The server keeps the list; this is the page's copy of it.
 */
let favouriteNames = new Set();
let favouritesLoaded = loadFavourites();
const favouritesSaving = new Set();

async function loadFavourites() {
  try {
    favouriteNames = new Set(await apiFetch('/api/favourites'));
    drawFavourites();
  } catch (e) { /* the hearts stay empty; clicking one still works */ }
}

function favouriteButton(name, extraClass = '') {
  const on = favouriteNames.has(name);
  return `<button type="button" class="favourite-btn ${extraClass}" data-favourite="${escHtml(name)}"
    aria-pressed="${on}" aria-label="${escHtml(`Favourite ${name}`)}" title="${on ? 'Remove from favourites' : 'Add to favourites'}">${on ? '♥' : '♡'}</button>`;
}

/** The label that marks a favourite in a list, next to labels like "In deck". */
function favouriteLabel(name) {
  return `<span class="badge badge-favourite ${favouriteNames.has(name) ? '' : 'hidden'}" data-favourite-label="${escHtml(name)}">♥ Favourite</span>`;
}

/** Bring every heart and label on the page in line with the list. */
function drawFavourites() {
  document.querySelectorAll('[data-favourite]').forEach(btn => {
    const on = favouriteNames.has(btn.dataset.favourite);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'Remove from favourites' : 'Add to favourites';
    btn.textContent = on ? '♥' : '♡';
  });
  document.querySelectorAll('[data-favourite-label]').forEach(label => {
    label.classList.toggle('hidden', !favouriteNames.has(label.dataset.favouriteLabel));
  });
}

async function toggleFavourite(name) {
  if (favouritesSaving.has(name)) return;
  favouritesSaving.add(name);
  await favouritesLoaded;   // the list may still be on its way
  const on = !favouriteNames.has(name);
  const apply = (value) => {
    if (value) favouriteNames.add(name); else favouriteNames.delete(name);
    drawFavourites();
  };
  apply(on);
  try {
    await apiFetch('/api/favourites', { method: 'POST', body: JSON.stringify({ name, favourite: on }) });
    document.dispatchEvent(new CustomEvent('favourite-changed', { detail: { name, favourite: on } }));
  } catch (e) {
    apply(!on);
    alert(`Could not change the favourite: ${e.message}`);
  } finally {
    favouritesSaving.delete(name);
  }
}

// Before anything else sees the click: hearts sit on tiles and rows that open the card
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('[data-favourite]');
  if (!btn) return;
  e.stopPropagation();
  toggleFavourite(btn.dataset.favourite);
}, true);

window.addEventListener('pageshow', (e) => { if (e.persisted) favouritesLoaded = loadFavourites(); });
