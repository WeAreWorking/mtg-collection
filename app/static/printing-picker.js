/**
 * The window on the Decks page that shows the owned printings of a card as pictures.
 * Labels and sorting come from decks.js.
 */
let printingPick = null;   // the options of openPrintingPicker while the window is open

/**
 * ``options`` has:
 * - ``name`` and ``printings``
 * - ``currentId`` and ``currentText``: the printing to mark, and what to call it
 * - ``max``: copies that can change. More than one adds a "how many" box.
 * - ``note``: a line above the pictures
 * - ``onPick(id, count)``: ``count`` is the text of that box. Returns why it can't be done, or nothing.
 * - ``onClose``: gives the keyboard focus back
 */
function openPrintingPicker(options) {
  printingPick = options;
  document.getElementById('printing-title').textContent = `${options.name}: choose a printing`;
  showMessage('printing-note', options.note);
  showMessage('printing-message', '');
  document.getElementById('printing-count').value = '1';
  document.getElementById('printing-count-max').textContent = `of ${options.max} copies`;
  document.getElementById('printing-count-wrap').classList.toggle('hidden', !(options.max > 1));
  const list = document.getElementById('printing-list');
  const rank = p => (p.id === options.currentId ? -1 : printingRank(p));
  list.innerHTML = [...options.printings].sort((a, b) => rank(a) - rank(b) || byPrinting(a, b)).map(p => printingTile(p, options)).join('');
  document.getElementById('printing-dialog').showModal();
  const current = list.querySelector('[aria-current]');
  (current || list.querySelector('button'))?.focus();
}

function printingTile(p, { currentId, currentText }) {
  const current = p.id === currentId;
  const full = !current && roomHere(p) <= 0;
  const decks = printingDecks(p);
  const used = p.quantity - sparePrintings(p);
  // A box named after a deck only says where the card was once
  const boxes = p.boxes.filter(b => !/^deck:/i.test(b)).join(', ');
  return `
    <button type="button" class="printing-tile ${full ? 'is-full' : ''}" ${current ? 'aria-current="true"' : ''} data-printing-id="${p.id}">
      ${p.image_uri
        ? `<img src="${escHtml(p.image_uri)}" alt="" loading="lazy" />`
        : '<span class="printing-tile-blank">No picture</span>'}
      <span class="printing-tile-label">${escHtml(shortPrintingLabel(p))}</span>
      <span class="printing-tile-text">${escHtml(p.set_name || '')}</span>
      <span class="printing-tile-text">own ${p.quantity}${used > p.quantity ? ` • <span class="finder-shared">${used} used</span>` : ''}</span>
      <span class="printing-tile-text ${decks ? 'printing-tile-decks' : ''}">${decks ? `In ${decks}` : 'Not in a deck'}</span>
      ${boxes ? `<span class="printing-tile-text">Box: ${escHtml(boxes)}</span>` : ''}
      ${full ? '<span class="badge badge-qty">All in this deck</span>' : ''}
      ${current ? `<span class="badge badge-qty">✓ ${escHtml(currentText)}</span>` : ''}
    </button>`;
}

function choosePrinting(id) {
  if (!printingPick) return;
  const problem = printingPick.onPick(id, document.getElementById('printing-count').value);
  showMessage('printing-message', problem);
  if (!problem) document.getElementById('printing-dialog').close();
}

function initPrintingPicker() {
  const dialog = document.getElementById('printing-dialog');
  dialog.addEventListener('click', (e) => {
    // The second click of a double click on the button that opened the window
    if (isRepeatClick(e)) return;
    const tile = e.target.closest('[data-printing-id]');
    if (tile) choosePrinting(Number(tile.dataset.printingId));
    else if (e.target === dialog || e.target.closest('#printing-close')) dialog.close();
  });
  dialog.addEventListener('keydown', (e) => {
    // The Enter that opened the window may still be down
    if (e.repeat && e.key === 'Enter') e.preventDefault();
  });
  // Also after Escape
  dialog.addEventListener('close', () => {
    const { onClose } = printingPick;
    printingPick = null;
    onClose();
  });
}
