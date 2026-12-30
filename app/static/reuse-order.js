/**
 * "Reuse order" on the Decks page: which deck's printings are taken first when
 * cards are added to another deck. Every click is saved.
 */
let reuseDecks = [];
let reuseRequest = 0;   // a late answer never replaces a newer one
let reuseSaving = Promise.resolve();

async function loadReuseOrder(error = '') {
  const request = ++reuseRequest;
  let problem = error;
  try {
    const decks = await apiFetch('/api/decks/order');
    if (request !== reuseRequest) return;
    reuseDecks = decks;
  } catch (e) {
    if (request !== reuseRequest) return;
    problem ||= `Could not load the order: ${e.message}`;
  }
  renderReuseOrder(problem);
}

/** Save the order on show. One save at a time, so that the last click is also the last to arrive. */
function saveReuseOrder() {
  const request = ++reuseRequest;
  const ids = reuseDecks.map(d => d.id);
  reuseSaving = reuseSaving.then(async () => {
    try {
      await apiFetch('/api/decks/order', { method: 'PUT', body: JSON.stringify({ ids }) });
    } catch (e) {
      if (request === reuseRequest) await loadReuseOrder(`Could not save the order: ${e.message}`);
    }
  });
}

function renderReuseOrder(error = '') {
  // The answer can arrive after a deck was opened
  document.getElementById('reuse-panel').classList.toggle('hidden', currentDeckId !== null || (reuseDecks.length < 2 && !error));
  document.getElementById('reuse-summary').textContent = `↕ Reuse order${reuseDecks.length ? `: ${reuseDecks[0].name} first` : ''}`;
  const message = document.getElementById('reuse-message');
  message.textContent = error;
  message.classList.toggle('hidden', !error);
  const last = reuseDecks.length - 1;
  document.getElementById('reuse-list').innerHTML = reuseDecks.map((deck, i) => `
    <li>
      <span class="reuse-name">${i + 1}. ${escHtml(deck.name)}</span>
      <button class="btn btn-ghost btn-sm" data-reuse="${deck.id},-1" ${i === 0 ? 'disabled' : ''} aria-label="${escHtml(`Move ${deck.name} up`)}">↑</button>
      <button class="btn btn-ghost btn-sm" data-reuse="${deck.id},1" ${i === last ? 'disabled' : ''} aria-label="${escHtml(`Move ${deck.name} down`)}">↓</button>
    </li>`).join('');
}

/** Swap a deck with its neighbour. The list moves at once, so that quick clicks add up. */
function moveReuseDeck(id, step) {
  const from = reuseDecks.findIndex(d => d.id === id);
  const to = from + step;
  if (from < 0 || !reuseDecks[to]) return;
  [reuseDecks[from], reuseDecks[to]] = [reuseDecks[to], reuseDecks[from]];
  renderReuseOrder();
  // Keep the focus on the deck that moved, on its other arrow at either end
  const buttons = [step, -step].map(s => document.querySelector(`[data-reuse="${id},${s}"]`));
  buttons.find(b => b && !b.disabled)?.focus();
  saveReuseOrder();
}

document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('reuse-list').addEventListener('click', (e) => {
    const button = e.target.closest('[data-reuse]');
    if (button) moveReuseDeck(...button.dataset.reuse.split(',').map(Number));
  });
});
