/**
 * "Needs sharing" on the Decks page: printings that more decks use than I own copies of.
 */
let sharedCards = [];
let sharingRequest = 0;   // a late answer never replaces a newer one

async function loadSharing(move) {
  const request = ++sharingRequest;
  let error = '';
  try {
    const cards = await (move
      ? apiFetch('/api/sharing/home', { method: 'POST', body: JSON.stringify(move) })
      : apiFetch('/api/sharing'));
    if (request !== sharingRequest) return;
    sharedCards = cards;
  } catch (e) {
    if (request !== sharingRequest) return;
    error = `${move ? 'Could not move the card' : 'Could not load this list'}: ${e.message}`;
  }
  renderSharing(error);
}

function renderSharing(error) {
  const count = sharedCards.length;
  // The answer can arrive after a deck was opened
  document.getElementById('sharing-panel').classList.toggle('hidden', currentDeckId !== null);
  document.getElementById('sharing-summary').textContent = count || error
    ? `⚡ Needs sharing (${count})`
    : '⚡ Needs sharing: nothing, you own enough copies for every deck';
  const message = document.getElementById('sharing-message');
  message.textContent = error;
  message.classList.toggle('hidden', !error);

  const list = document.getElementById('sharing-list');
  list.innerHTML = sharedCards.map((card, i) => `
    <div class="sharing-row">
      ${card.image_uri ? `<img src="${escHtml(card.image_uri)}" class="deck-card-thumb" alt="" loading="lazy" />` : '<div class="deck-card-thumb"></div>'}
      <div class="sharing-card">
        <div class="deck-card-row-name">${escHtml(card.name)}</div>
        <div class="form-hint">${escHtml(sharedPrinting(card))}</div>
        <div class="form-hint">You own ${card.owned}, your decks use ${card.needed}</div>
      </div>
      <ul class="sharing-decks">${card.decks.map((deck, j) => sharingDeck(card, deck, i, j)).join('')}</ul>
    </div>`).join('');
  list.querySelectorAll('[data-move]').forEach(btn => btn.addEventListener('click', () => {
    const [i, j] = btn.dataset.move.split(',').map(Number);
    list.querySelectorAll('button').forEach(b => { b.disabled = true; });
    const { name, scryfall_id, foil, decks } = sharedCards[i];
    loadSharing({ name, scryfall_id, foil, deck_id: decks[j].id });
  }));
}

function sharedPrinting(card) {
  return `${(card.set_code || '').toUpperCase()} ${card.collector_number || ''}${card.foil ? ' ✦ foil' : ''}`.trim();
}

function sharingDeck(card, deck, i, j) {
  const missing = deck.quantity - deck.real;
  const many = deck.quantity > 1;
  const labels = [
    deck.real ? `<span class="badge badge-qty">Real card${many ? ` ×${deck.real}` : ''}</span>` : '',
    missing ? `<span class="badge badge-set">Stand-in${many ? ` ×${missing}` : ''}</span>` : '',
  ].join(' ');
  const move = missing
    ? `<button class="btn btn-ghost btn-sm" data-move="${i},${j}" aria-label="${escHtml(`Move the real ${card.name} ${sharedPrinting(card)} to ${deck.name}`)}">Move real card here</button>`
    : '';
  return `<li><span class="sharing-deck-name">${escHtml(deck.name)}</span> ${labels} ${move}</li>`;
}
