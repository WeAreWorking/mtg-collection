/**
 * MTG Collection & SORTING Deck Hub — shared frontend (Collection, Decks, Import).
 * Vanilla JS, no build step. The SORTING builder lives in sorting.js.
 */

// ── Mana symbols ──────────────────────────────────────────────────────────────
// "{2}{W/U}" → <img> tags from /static/mana, falling back to Scryfall's SVGs.
function formatManaCost(manaCost) {
  if (!manaCost) return '<span style="color:var(--text-dim);">—</span>';
  return manaCost.replace(/\{([A-Za-z0-9\/]+)\}/g, (match, sym) => {
    const clean = sym.replace('/', '').toUpperCase();
    return `<img src="/static/mana/${clean}.svg" class="mana-symbol" alt="${match}" title="${match}" onerror="this.onerror=null; this.src='https://svgs.scryfall.io/card-symbols/${clean}.svg';" />`;
  });
}

// ── Shared state ──────────────────────────────────────────────────────────────
let currentPage = 1;
let currentFilters = {};
let searchDebounceTimer = null;
let showImages = localStorage.getItem('mtg_show_images') !== 'false'; // default true

// ── API helpers ───────────────────────────────────────────────────────────────
async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Request failed' }));
    throw Object.assign(new Error(err.error || `HTTP ${res.status}`), { status: res.status, code: err.code });
  }
  return res.json();
}

// ── Navbar totals ─────────────────────────────────────────────────────────────
async function loadNavStats() {
  try {
    const stats = await apiFetch('/api/stats');
    const uCount = stats.unique_cards.toLocaleString();
    const tCount = stats.total_cards.toLocaleString();
    const cardsEl = document.getElementById('stat-cards');
    if (cardsEl) cardsEl.textContent = `${tCount} cards (${uCount} unique)`;

    const decksEl = document.getElementById('stat-decks');
    if (decksEl) decksEl.textContent = `${stats.total_decks} deck${stats.total_decks !== 1 ? 's' : ''}`;

    const valEl = document.getElementById('stat-value');
    if (valEl) {
      if (stats.total_value_usd > 0) {
        valEl.textContent = `${stats.total_value_usd_fmt} USD (${stats.total_value_cad_fmt} CAD)`;
      } else {
        valEl.textContent = 'Valuation available';
      }
    }
  } catch (e) { /* silent */ }
}

// Navbar ↻: re-fetch every price from Scryfall
document.addEventListener('DOMContentLoaded', () => {
  const btnRefresh = document.getElementById('btn-refresh-prices');
  if (btnRefresh) {
    btnRefresh.addEventListener('click', async () => {
      btnRefresh.textContent = '⏳';
      btnRefresh.disabled = true;
      try {
        const res = await apiFetch('/api/collection/refresh-prices', { method: 'POST' });
        alert(res.message || 'Market prices updated!');
        await loadNavStats();
        if (typeof loadCollection === 'function') loadCollection();
      } catch (err) {
        alert('Failed to refresh prices: ' + err.message);
      } finally {
        btnRefresh.textContent = '↻';
        btnRefresh.disabled = false;
      }
    });
  }
});

// ── Card detail modal ─────────────────────────────────────────────────────────
const modal        = document.getElementById('card-modal');
const modalInner   = document.getElementById('modal-inner');
const modalCloseBtn = document.getElementById('modal-close-btn');

function openModal() {
  modal.classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeModal() {
  modal.classList.add('hidden');
  document.body.style.overflow = '';
  modalInner.innerHTML = '<div class="modal-loading">Loading…</div>';
}

modalCloseBtn.addEventListener('click', closeModal);
modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

/**
 * Open the card modal for a grouped collection entry (from /api/collection),
 * fetching the live Scryfall card for prices and buy links.
 */
async function openCardModal(card) {
  openModal();
  modalInner.innerHTML = '<div class="modal-loading">Loading card details…</div>';

  let scryfallCard = null;
  if (card.scryfall_id) {
    try {
      scryfallCard = await apiFetch(`/api/scryfall/card/${card.scryfall_id}`);
    } catch (e) { /* offline: show cached data only */ }
  }

  renderCardModal(card, scryfallCard);
}

/**
 * Price box for the card modal. TCGplayer USD (with CAD) comes from the
 * cached collection row; Cardmarket EUR, MTGO tix and the buy links come from
 * the live Scryfall card when it was fetched.
 */
function renderPriceBox(card, sc) {
  const mp = card.market_prices || {};
  const live = sc.prices || {};
  const foil = !!card.foil;
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const fmt = (v, prefix = '', suffix = '') => (v === null || Number.isNaN(v) ? '—' : `${prefix}${v.toFixed(2)}${suffix}`);

  // Scryfall prices are near mint; every copy is valued as Lightly Played
  const lp = mp.lp_factor || 0.85;
  const liveUsd = num(foil ? (live.usd_foil ?? live.usd_etched ?? live.usd) : (live.usd ?? live.usd_foil));
  const usd = mp.tcgplayer?.usd ?? (liveUsd !== null ? liveUsd * lp : null);
  const nmUsd = mp.tcgplayer?.nm_usd ?? liveUsd;
  const cad = mp.tcgplayer?.cad ?? (usd !== null && mp.rate_usd_cad ? usd * mp.rate_usd_cad : null);
  const nmEur = num(foil ? (live.eur_foil ?? live.eur) : (live.eur ?? live.eur_foil));
  const eur = nmEur !== null ? nmEur * lp : null;
  const lpPct = Math.round(lp * 100);
  const tix = num(live.tix) ?? mp.mtgo?.tix ?? null;
  const rateStr = mp.rate_usd_cad ? `1 USD = C$${mp.rate_usd_cad.toFixed(2)}` : '';

  const tile = (label, main, sub) => `
    <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.06);border-radius:6px;padding:0.6rem 0.8rem;">
      <div style="font-size:0.75rem;color:var(--text-muted);text-transform:uppercase;">${label}</div>
      <div style="font-size:1.15rem;font-weight:700;color:#fff;font-family:var(--font-mono);margin:2px 0;">${main}</div>
      ${sub ? `<div style="font-size:0.85rem;color:var(--gold);font-weight:600;font-family:var(--font-mono);">${sub}</div>` : ''}
    </div>`;

  const buy = sc.purchase_uris || {};
  const links = [['tcgplayer', 'TCGplayer'], ['cardkingdom', 'Card Kingdom'], ['cardmarket', 'Cardmarket']]
    .filter(([key]) => buy[key])
    .map(([key, label]) => `<a href="${escHtml(buy[key])}" target="_blank" rel="noopener" class="btn btn-ghost btn-sm">${label} ↗</a>`)
    .join('');

  return `
    <div class="modal-pricing-box" style="margin-top:1rem;background:rgba(0,0,0,0.25);border:1px solid rgba(255,255,255,0.08);border-radius:8px;padding:1rem;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;gap:0.5rem;flex-wrap:wrap;">
        <div style="font-weight:700;color:#fff;font-size:0.95rem;">💰 Prices${foil ? ' (foil)' : ''} · Lightly Played</div>
        ${rateStr ? `<span class="badge" style="background:rgba(0,240,255,0.1);color:var(--cyan);font-size:0.75rem;">${rateStr}</span>` : ''}
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:0.75rem;">
        ${tile('TCGplayer (LP)', fmt(usd, '$'), cad !== null ? fmt(cad, 'C$', ' CAD') : '')}
        ${tile('Cardmarket (LP)', fmt(eur, '€'), '')}
        ${tile('MTGO (Cardhoarder)', fmt(tix, '', ' tix'), '')}
      </div>
      ${links ? `<div style="display:flex;gap:0.4rem;flex-wrap:wrap;margin-top:0.75rem;">${links}</div>` : ''}
      <p style="font-size:0.72rem;color:var(--text-dim);margin:0.5rem 0 0;">Prices via Scryfall, valued as Lightly Played (${lpPct}% of near mint${nmUsd !== null ? `: NM ${fmt(nmUsd, '$')}` : ''}${nmEur !== null ? ` / ${fmt(nmEur, '€')}` : ''}). Collection totals use the TCGplayer LP price.</p>
    </div>`;
}

function renderCardModal(card, scryfallCard) {
  const sc = scryfallCard || {};
  const name        = card.name;
  const typeLine    = card.type_line || sc.type_line || '';
  const manaCost    = card.mana_cost || sc.mana_cost || '';
  const oracleText  = card.oracle_text || sc.oracle_text || '';
  const rarity      = card.rarity || sc.rarity || '';
  const setName     = card.set_name || sc.set_name || '';
  const setCode     = card.set_code || (sc.set || '').toUpperCase();
  const scryfallUri = sc.scryfall_uri || (card.scryfall_id
    ? `https://scryfall.com/card/${card.scryfall_id}` : '');


  // Every owned printing of this name (sets, finishes, storage boxes)
  const printings = Array.isArray(card.printings) ? card.printings : [];
  const printingsCount = card.printings_count || printings.length || 1;
  const totalQty = card.quantity || 1;

  // Build image section
  let imageSectionHtml = '';
  if (card.image_uri_back) {
    imageSectionHtml = `
      <div class="modal-image modal-image-dfc">
        <img id="modal-main-image" src="${card.image_uri}" alt="${escHtml(name)} front" loading="lazy" />
        <img src="${card.image_uri_back}" alt="${escHtml(name)} back" loading="lazy" />
      </div>`;
  } else if (card.image_uri) {
    imageSectionHtml = `
      <div class="modal-image">
        <img id="modal-main-image" src="${card.image_uri}" alt="${escHtml(name)}" loading="lazy" />
      </div>`;
  } else {
    imageSectionHtml = `<div class="modal-image" style="background:var(--bg-elevated);border-radius:var(--radius-sm);aspect-ratio:63/88;display:flex;align-items:center;justify-content:center;color:var(--text-dim);">No image</div>`;
  }

  const printingBrowserHtml = (card.id && printings.length > 0) ? `
    <div class="printing-browser" id="printing-browser" style="margin-top:0.6rem;">
      <div class="printing-browser-track">
        ${printings.map((p, idx) => `
          <button type="button" class="printing-browser-thumb ${idx === 0 ? 'active' : ''}" data-printing-id="${p.id}" data-image="${escHtml(p.image_uri || card.image_uri || '')}" title="${escHtml((p.set_code || '') + (p.collector_number ? ' #' + p.collector_number : '') + (p.foil ? ' Foil' : ''))} — click to preview">
            ${p.image_uri || card.image_uri ? `<img class="printing-thumb" src="${p.image_uri || card.image_uri}" alt="${escHtml(name)} ${escHtml(p.set_code || '')}" loading="lazy" onerror="this.style.display='none'" />` : `<span class="printing-thumb-placeholder">No img</span>`}
            <span class="printing-browser-label">${escHtml(p.set_code || '—')}${p.foil ? '✦' : ''} ×${p.quantity}</span>
          </button>
        `).join('')}
      </div>
      <p style="font-size:0.75rem;color:var(--text-dim);margin-top:0.4rem;">Scroll / click a printing to preview it. Hover a thumbnail in the list below for a large preview.</p>
    </div>
  ` : '';

  const printingsHtml = (card.id && printings.length > 0) ? `
    <div style="margin-top:1rem;background:rgba(0,0,0,0.25);border:1px solid rgba(255,255,255,0.08);border-radius:8px;padding:1rem;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.6rem;flex-wrap:wrap;gap:0.4rem;">
        <div style="font-weight:700;color:#fff;">📚 Printings — ×${totalQty} total${printingsCount > 1 ? ` (${printingsCount} printings)` : ''}</div>
        <span class="badge badge-set">${escHtml((card.sets || []).join(' + ') || setCode || '—')}</span>
      </div>
      ${printingBrowserHtml}
      <div style="display:flex;flex-direction:column;gap:0.5rem;">
        ${printings.map((p, idx) => `
          <div class="printing-row" data-printing-id="${p.id}" style="display:grid;grid-template-columns:44px 70px 1fr 90px 110px auto auto;gap:0.5rem;align-items:center;background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.06);border-radius:6px;padding:0.5rem 0.6rem;">
            <span class="printing-thumb-wrap" data-image="${escHtml(p.image_uri || card.image_uri || '')}" title="${escHtml(name)} ${escHtml(p.set_code || '')}${p.foil ? ' Foil' : ''}">
              ${(p.image_uri || card.image_uri)
                ? `<img class="printing-thumb" src="${p.image_uri || card.image_uri}" alt="${escHtml(name)} ${escHtml(p.set_code || '')}" loading="lazy" style="width:36px;height:50px;object-fit:cover;border-radius:3px;cursor:zoom-in;" onerror="this.style.display='none'" />
                   <span class="printing-hover-preview"><img src="${p.image_uri || card.image_uri}" alt="" /></span>`
                : `<span style="width:36px;height:50px;background:var(--bg-elevated);border-radius:3px;display:inline-flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:0.6rem;">No img</span>`}
            </span>
            <span class="badge badge-set" title="Set • Collector #">${escHtml(p.set_code || '—')}${p.collector_number ? ' #' + escHtml(p.collector_number) : ''}</span>
            <span style="font-size:0.82rem;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${escHtml(p.storage_location || '')}">${p.foil ? '✦ Foil • ' : ''}${escHtml(p.storage_location || 'Binder')}</span>
            <label style="display:flex;align-items:center;gap:0.3rem;font-size:0.78rem;color:var(--text-dim);">Qty
              <input type="number" class="filter-input printing-qty" data-id="${p.id}" value="${p.quantity}" min="0" style="width:60px;padding:0.25rem 0.4rem;" />
            </label>
            <select class="filter-select printing-foil" data-id="${p.id}" style="padding:0.25rem 0.4rem;font-size:0.8rem;">
              <option value="false" ${!p.foil ? 'selected' : ''}>Non-foil</option>
              <option value="true" ${p.foil ? 'selected' : ''}>Foil ✦</option>
            </select>
            <button type="button" class="btn btn-primary btn-sm printing-add-btn" data-id="${p.id}" title="Add one more copy of this exact printing (no need to look up the set code)">＋ Add</button>
            <button class="btn btn-ghost btn-sm printing-delete" data-id="${p.id}" title="Remove this printing">✕</button>
          </div>
        `).join('')}
      </div>
      <div style="margin-top:0.6rem;">
        <label class="form-label">Storage Location for all printings →</label>
        <div style="display:flex;gap:0.5rem;margin-top:0.3rem;">
          <input type="text" class="filter-input" id="edit-storage-all" placeholder="e.g. SORTING Tray — leave blank to keep per-printing boxes" style="flex:1;" />
          <button type="button" class="btn btn-ghost btn-sm" id="btn-apply-storage-all">Apply to all</button>
        </div>
        <p style="font-size:0.75rem;color:var(--text-dim);margin-top:0.4rem;">Per-printing qty/foil is saved with “Save Changes”. “＋ Add” adds one copy of that exact printing immediately. Deleting a printing removes only that set/foil copy; when the last copy is gone the card is also removed from decks.</p>
      </div>
    </div>
  ` : '';

  modalInner.innerHTML = `
    <div class="modal-layout">
      ${imageSectionHtml}
      <div class="modal-info">
        <div>
          <div class="modal-name">${escHtml(name)} ${favouriteButton(name)}</div>
          <div class="modal-type">${escHtml(typeLine)}</div>
          ${manaCost ? `<div class="modal-mana">${formatManaCost(manaCost)}</div>` : ''}
          ${printingsCount > 1 ? `<div style="margin-top:0.4rem;"><span class="badge badge-qty">×${totalQty} • ${printingsCount} printings</span></div>` : ``}
        </div>
        ${oracleText ? `<div class="modal-text">${escHtml(oracleText)}</div>` : ''}
        
        <div class="modal-meta-grid">
          <div class="modal-meta-item">
            <div class="modal-meta-label">Set(s)</div>
            <div class="modal-meta-value">${escHtml((card.sets || []).join(', ') || (setName ? `${setName} (${setCode})` : setCode))}</div>
          </div>
          <div class="modal-meta-item">
            <div class="modal-meta-label">Rarity</div>
            <div class="modal-meta-value rarity-${rarity}">${capitalize(rarity)}</div>
          </div>
          <div class="modal-meta-item">
            <div class="modal-meta-label">Finish</div>
            <div class="modal-meta-value">${card.foil ? '✦ Foil' : 'Non-Foil'}</div>
          </div>
          <div class="modal-meta-item">
            <div class="modal-meta-label">Mana Value</div>
            <div class="modal-meta-value">${card.cmc ?? sc.cmc ?? '—'}</div>
          </div>
        </div>

        ${renderPriceBox(card, sc)}
      </div>
    </div>

    ${printingsHtml}

    <!-- Edit section (only shown for collection cards with an id) -->
    ${card.id && printings.length === 0 ? `
    <div class="modal-edit-form" id="modal-edit-form" style="margin-top: 1rem;">
      <div class="form-group">
        <label class="form-label">Quantity</label>
        <input type="number" class="filter-input" id="edit-qty"
               value="${card.quantity}" min="1" />
      </div>
      <div class="form-group">
        <label class="form-label">Foil</label>
        <select class="filter-select" id="edit-foil">
          <option value="false" ${!card.foil ? 'selected' : ''}>Non-foil</option>
          <option value="true"  ${card.foil  ? 'selected' : ''}>Foil</option>
        </select>
      </div>
      <div class="form-group">
        <label class="form-label">Storage Location / Box</label>
        <input type="text" class="filter-input" id="edit-storage"
               value="${escHtml(card.storage_location || '')}" placeholder="e.g. SORTING Tray, Binder A, Commander Box" />
      </div>
    </div>
    ` : ''}

    <div class="modal-actions" style="margin-top: 1rem;">
      ${card.id ? `
        <button class="btn btn-primary" id="btn-save-card">Save Changes</button>
        <button class="btn btn-danger btn-sm" id="btn-delete-card">Remove from Collection</button>
      ` : ''}
      ${scryfallUri ? `
        <a href="${scryfallUri}" target="_blank" rel="noopener" class="btn btn-ghost">
          View on Scryfall ↗
        </a>
      ` : ''}
    </div>
  `;

  // Wire up buttons
  if (card.id) {
    const saveBtn = document.getElementById('btn-save-card');
    if (saveBtn) saveBtn.addEventListener('click', async () => {
      try {
        if (printings.length > 0) {
          const rows = modalInner.querySelectorAll('.printing-row');
          const zeroed = [...rows].filter(row => parseInt(row.querySelector('.printing-qty').value, 10) === 0);
          if (zeroed.length) {
            const labels = zeroed.map(row => row.querySelector('.badge-set')?.textContent.trim() || 'printing').join(', ');
            const lastCopy = zeroed.length === rows.length;
            const msg = `Quantity 0 removes ${zeroed.length === 1 ? 'this printing' : `these ${zeroed.length} printings`} of "${name}" from your collection (${labels}).`
              + (lastCopy ? ' These are the last copies, so the card will also be removed from decks.' : '')
              + '\n\nContinue?';
            if (!confirm(msg)) return;
          }
          for (const row of rows) {
            const pid = row.dataset.printingId;
            const qtyEl = row.querySelector('.printing-qty');
            const foilEl = row.querySelector('.printing-foil');
            const qty = parseInt(qtyEl.value, 10);
            const foil = foilEl.value === 'true';
            if (isNaN(qty) || qty < 0) continue;
            if (qty === 0) {
              await apiFetch(`/api/collection/${pid}`, { method: 'DELETE' });
            } else {
              await apiFetch(`/api/collection/${pid}`, {
                method: 'PUT',
                body: JSON.stringify({ quantity: qty, foil }),
              });
            }
          }
          const applyAll = document.getElementById('edit-storage-all');
          if (applyAll && applyAll.value.trim()) {
            // Rows deleted above (qty 0) are skipped by the server
            await apiFetch('/api/collection/bulk-edit', {
              method: 'POST',
              body: JSON.stringify({ ids: [...rows].map(r => Number(r.dataset.printingId)), storage_location: applyAll.value.trim() }),
            });
          }
        } else {
          const payload = {
            quantity: parseInt(document.getElementById('edit-qty').value, 10),
            foil: document.getElementById('edit-foil').value === 'true',
            storage_location: document.getElementById('edit-storage').value,
          };
          await apiFetch(`/api/collection/${card.id}`, {
            method: 'PUT',
            body: JSON.stringify(payload),
          });
        }
        closeModal();
        if (typeof loadCollection === 'function') loadCollection();
        loadNavStats();
      } catch (e) { alert('Error saving: ' + e.message); }
    });

    const delBtn = document.getElementById('btn-delete-card');
    if (delBtn) delBtn.addEventListener('click', async () => {
      const msg = printings.length > 1
        ? `Remove all ${printingsCount} printings of "${name}" from your collection? The card will also be removed from decks.`
        : `Remove "${name}" from your collection? If this is the last copy, it will also be removed from decks.`;
      if (!confirm(msg)) return;
      try {
        if (printings.length > 0) {
          const res = await apiFetch('/api/collection/bulk-delete', {
            method: 'POST',
            body: JSON.stringify({ ids: printings.map(p => p.id) }),
          });
          if (res.removed_from_decks) alert(`Removed from ${res.removed_from_decks} deck slot(s) as well.`);
        } else {
          const res = await apiFetch(`/api/collection/${card.id}`, { method: 'DELETE' });
          if (res.removed_from_decks) alert(`Removed from ${res.removed_from_decks} deck slot(s) as well.`);
        }
        closeModal();
        if (typeof loadCollection === 'function') loadCollection();
        loadNavStats();
      } catch (e) { alert('Error deleting: ' + e.message); }
    });

    // Per-printing delete (removes just that set/foil row; last copy clears decks)
    modalInner.querySelectorAll('.printing-delete').forEach(btn => {
      btn.addEventListener('click', async () => {
        const pid = btn.dataset.id;
        const printing = printings.find(p => String(p.id) === String(pid));
        const label = printing ? `${printing.set_code || ''} ${printing.foil ? 'foil' : ''}`.trim() : 'this printing';
        if (!confirm(`Remove ${label} copy from collection?`)) return;
        try {
          const res = await apiFetch(`/api/collection/${pid}`, { method: 'DELETE' });
          const row = btn.closest('.printing-row');
          if (res.removed_from_decks) {
            alert(`Last copy removed — also removed from ${res.removed_from_decks} deck slot(s).`);
            closeModal();
            if (typeof loadCollection === 'function') loadCollection();
            loadNavStats();
          } else {
            if (row) row.remove();
          }
        } catch (e) { alert('Error deleting printing: ' + e.message); }
      });
    });

    const applyBtn = document.getElementById('btn-apply-storage-all');
    if (applyBtn) applyBtn.addEventListener('click', async () => {
      const loc = document.getElementById('edit-storage-all').value.trim();
      if (!loc) { alert('Enter a storage location first.'); return; }
      try {
        await apiFetch('/api/collection/bulk-edit', {
          method: 'POST',
          body: JSON.stringify({ ids: printings.map(p => p.id), storage_location: loc }),
        });
        closeModal();
        if (typeof loadCollection === 'function') loadCollection();
        loadNavStats();
      } catch (e) { alert('Error updating storage: ' + e.message); }
    });

    // Printing browser: click thumb to preview, hover thumb for large preview
    const browserThumbs = modalInner.querySelectorAll('.printing-browser-thumb');
    const previewPrinting = (imgSrc) => {
      const mainImg = document.getElementById('modal-main-image');
      if (mainImg && imgSrc) mainImg.src = imgSrc;
    };
    browserThumbs.forEach(thumb => {
      thumb.addEventListener('click', () => {
        browserThumbs.forEach(t => t.classList.remove('active'));
        thumb.classList.add('active');
        previewPrinting(thumb.dataset.image);
        modalInner.querySelectorAll('.printing-row').forEach(row => {
          row.classList.toggle('printing-selected', row.dataset.printingId === thumb.dataset.printingId);
        });
      });
      thumb.addEventListener('mouseenter', () => previewPrinting(thumb.dataset.image));
    });
    modalInner.querySelectorAll('.printing-thumb-wrap').forEach(wrap => {
      wrap.addEventListener('mouseenter', () => previewPrinting(wrap.dataset.image));
    });
    modalInner.querySelectorAll('.printing-row').forEach(row => {
      row.addEventListener('mouseenter', () => {
        const img = row.querySelector('.printing-thumb');
        if (img && img.src) previewPrinting(img.src);
      });
    });

    // Add one copy of this exact printing (no set-code lookup needed)
    modalInner.querySelectorAll('.printing-add-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const pid = btn.dataset.id;
        const printing = printings.find(p => String(p.id) === String(pid));
        if (!printing) return;
        btn.disabled = true;
        btn.textContent = '…';
        try {
          const current = printing.quantity || 0;
          const updated = await apiFetch(`/api/collection/${pid}`, {
            method: 'PUT',
            body: JSON.stringify({ quantity: current + 1 }),
          });
          printing.quantity = updated.quantity != null ? updated.quantity : current + 1;
          // Refresh modal + collection so totals/previews stay in sync
          closeModal();
          if (typeof loadCollection === 'function') await loadCollection();
          loadNavStats();
          // Reopen with fresh data so the new total is visible immediately
          const fresh = lastCollectionCards.find(c => c.name === card.name) || card;
          openCardModal({ ...fresh, printings: (fresh.printings && fresh.printings.length ? fresh.printings : printings) });
        } catch (e) {
          alert('Could not add a copy: ' + e.message);
          btn.disabled = false;
          btn.textContent = '＋ Add';
        }
      });
    });
  }
}

// ── Collection page ───────────────────────────────────────────────────────────
let viewMode = localStorage.getItem('mtg_view_mode') || 'table'; // default to spreadsheet table

function updateViewModeUI() {
  const grid = document.getElementById('card-grid');
  const tableWrapper = document.getElementById('card-table-wrapper');
  const icon = document.getElementById('toggle-view-icon');
  const label = document.getElementById('toggle-view-label');

  if (viewMode === 'table') {
    if (grid) grid.classList.add('hidden');
    if (tableWrapper) tableWrapper.classList.remove('hidden');
    if (icon) icon.textContent = '🖼️';
    if (label) label.textContent = 'Visual Grid View';
  } else {
    if (tableWrapper) tableWrapper.classList.add('hidden');
    if (grid) grid.classList.remove('hidden');
    if (icon) icon.textContent = '📊';
    if (label) label.textContent = 'Spreadsheet View';
  }
}

async function populateDeckFilter() {
  const select = document.getElementById('filter-deck');
  if (!select) return;
  try {
    const [decks, locations] = await Promise.all([
      apiFetch('/api/decks').catch(() => []),
      apiFetch('/api/collection/storage-locations').catch(() => []),
    ]);

    let html = `
      <option value="">All Decks, Boxes &amp; Pool</option>
      <option value="favourites">♥ Favourites</option>
      <optgroup label="SORTING System">
        <option value="shared">⚡ SORTING Shared (2+ decks)</option>
        <option value="unassigned">📦 Binder / Unassigned</option>
      </optgroup>
    `;

    if (decks && decks.length > 0) {
      html += `<optgroup label="Decks">`;
      decks.forEach(d => {
        html += `<option value="deck:${d.id}">🗂️ ${escHtml(d.name)}</option>`;
      });
      html += `</optgroup>`;
    }

    if (locations && locations.length > 0) {
      html += `<optgroup label="Storage Boxes &amp; Binders">`;
      locations.forEach(loc => {
        html += `<option value="storage:${escHtml(loc)}">📦 ${escHtml(loc)}</option>`;
      });
      html += `</optgroup>`;
    }

    // Keep the current filter; a box that no longer exists falls back to "All"
    const current = select.value;
    select.innerHTML = html;
    select.value = current;
    if (select.selectedIndex < 0) select.value = '';
  } catch (e) { /* silent */ }
}

// ── Bulk selection and remove ──────────────────────────────────────────────────
// Selected cards keyed by name, holding their grouped data (survives paging)
let bulkSelected = new Map();
let lastCollectionCards = [];

function toggleBulkSelection(card, checked) {
  if (checked) bulkSelected.set(card.name, card);
  else bulkSelected.delete(card.name);
  // Keep every matching checkbox (table + grid) in sync
  document.querySelectorAll('.bulk-select').forEach(cb => {
    if (cb.dataset && cb.dataset.name === card.name) cb.checked = checked;
  });
  updateBulkBar();
}

function selectAllOnPage() {
  (lastCollectionCards || []).forEach(card => bulkSelected.set(card.name, card));
  document.querySelectorAll('.bulk-select').forEach(cb => {
    const card = (lastCollectionCards || []).find(c => c.name === cb.dataset.name);
    cb.checked = !!card;
  });
  updateBulkBar();
}

async function selectAllMatchingFilter() {
  // Fetch every page of the current filter (1000 per page, up to 10 pages) so
  // "all matching" covers more than the visible page.
  const currentParams = new URLSearchParams({
    q: document.getElementById('search-q')?.value.trim() || '',
    in_deck: document.getElementById('filter-deck')?.value || '',
    color: document.getElementById('filter-color')?.value || '',
    rarity: document.getElementById('filter-rarity')?.value || '',
    foil: document.getElementById('filter-foil')?.value || '',
    sort: document.getElementById('filter-sort')?.value || 'name',
    order: document.getElementById('filter-order')?.value || 'asc',
    page: 1,
    per_page: 1000,
  });
  try {
    let page = 1;
    let pages = 1;
    while (page <= pages && page <= 10) {
      currentParams.set('page', String(page));
      const data = await apiFetch(`/api/collection?${currentParams.toString()}`);
      (data.cards || []).forEach(card => bulkSelected.set(card.name, card));
      pages = data.pages || 1;
      page += 1;
    }
    document.querySelectorAll('.bulk-select').forEach(cb => {
      cb.checked = bulkSelected.has(cb.dataset.name);
    });
    updateBulkBar();
  } catch (e) {
    // Fallback to current page if fetch fails
    selectAllOnPage();
  }
}

function updateBulkBar() {
  const barBtn = document.getElementById('btn-bulk-remove');
  const clearBtn = document.getElementById('btn-bulk-clear');
  const countEl = document.getElementById('bulk-remove-count');
  const selected = [...bulkSelected.values()];
  const totalCopies = selected.reduce((a, c) => a + (c.quantity || 0), 0);
  const show = selected.length > 0;
  if (barBtn) {
    barBtn.classList.toggle('hidden', !show);
    if (countEl) countEl.textContent = `${selected.length} name${selected.length !== 1 ? 's' : ''} · ${totalCopies} copies`;
  }
  if (clearBtn) clearBtn.classList.toggle('hidden', !show);
  document.getElementById('btn-bulk-edit')?.classList.toggle('hidden', !show);
  document.getElementById('btn-bulk-deck')?.classList.toggle('hidden', !show);
  syncSelectAllCheckbox();
}

function syncSelectAllCheckbox() {
  const selAll = document.getElementById('select-all-cards');
  if (!selAll) return;
  const boxes = [...document.querySelectorAll('.bulk-select')];
  if (!boxes.length) { selAll.checked = false; selAll.indeterminate = false; return; }
  const checked = boxes.filter(b => b.checked).length;
  selAll.checked = checked === boxes.length && checked > 0;
  selAll.indeterminate = checked > 0 && checked < boxes.length;
}

function clearBulkSelection() {
  bulkSelected.clear();
  document.querySelectorAll('.bulk-select').forEach(cb => { cb.checked = false; });
  const selAll = document.getElementById('select-all-cards');
  if (selAll) { selAll.checked = false; selAll.indeterminate = false; }
  updateBulkBar();
}

function openBulkRemove() {
  if (!bulkSelected.size) return;
  const selected = [...bulkSelected.values()];
  const list = document.getElementById('bulk-remove-list');
  if (!list) return;
  list.innerHTML = selected.map(card => {
    const printings = card.printings && card.printings.length ? card.printings : [
      { id: card.id, set_code: card.set_code, collector_number: card.collector_number, foil: card.foil, quantity: card.quantity, storage_location: card.storage_location, image_uri: card.image_uri }
    ];
    const total = printings.reduce((a, p) => a + (p.quantity || 0), 0) || card.quantity || 0;
    const rows = printings.map(p => {
      const owned = p.quantity || 0;
      const img = p.image_uri || card.image_uri || '';
      const label = `${p.set_code || '—'}${p.collector_number ? ' #' + p.collector_number : ''}${p.foil ? ' ✦Foil' : ''}${p.storage_location ? ' @ ' + p.storage_location : ''}`;
      return `
        <div class="bulk-printing-row" style="display:flex; align-items:center; gap:0.6rem; background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06); border-radius:6px; padding:0.5rem;">
          ${img ? `<img src="${img}" alt="${escHtml(card.name)}" loading="lazy" style="width:36px;height:50px;object-fit:cover;border-radius:3px;flex-shrink:0;" onerror="this.style.display='none'" />`
                : `<span style="width:36px;height:50px;background:var(--bg-elevated);border-radius:3px;display:inline-flex;align-items:center;justify-content:center;color:var(--text-dim);font-size:0.6rem;">No img</span>`}
          <span class="badge badge-set" style="flex-shrink:0;">${escHtml(label)}</span>
          <span style="flex:1; font-size:0.8rem; color:var(--text-muted); font-family:var(--font-mono);">Owned ×${owned}</span>
          <label style="display:flex; align-items:center; gap:0.35rem; font-size:0.78rem; color:var(--text-dim);">Remove
            <input type="number" class="filter-input bulk-remove-qty" data-printing-id="${p.id}" value="${owned}" min="0" max="${owned}" style="width:64px; padding:0.25rem 0.4rem;" />
          </label>
        </div>`;
    }).join('');
    return `
      <div class="bulk-card-group">
        <div style="display:flex; align-items:center; gap:0.5rem; margin-bottom:0.4rem;">
          <span style="font-weight:700; color:#fff;">${escHtml(card.name)}</span>
          <span class="badge badge-qty">×${total} owned</span>
          ${printings.length > 1 ? `<span class="badge badge-printings">${printings.length} printings</span>` : ''}
        </div>
        <div style="display:flex; flex-direction:column; gap:0.4rem;">${rows}</div>
      </div>`;
  }).join('');
  updateBulkRemoveTotal();
  list.querySelectorAll('.bulk-remove-qty').forEach(inp => inp.addEventListener('input', updateBulkRemoveTotal));
  document.getElementById('bulk-remove-modal')?.classList.remove('hidden');
}

function updateBulkRemoveTotal() {
  const inputs = document.querySelectorAll('.bulk-remove-qty');
  let copies = 0, printings = 0;
  inputs.forEach(inp => {
    const v = Math.min(Math.max(parseInt(inp.value, 10) || 0, 0), parseInt(inp.max, 10) || 0);
    copies += v;
    if (v > 0) printings += 1;
  });
  const totalEl = document.getElementById('bulk-remove-total');
  if (totalEl) totalEl.textContent = `Will remove ${copies} ${copies === 1 ? 'copy' : 'copies'} across ${printings} printing${printings !== 1 ? 's' : ''} (${bulkSelected.size} card name${bulkSelected.size !== 1 ? 's' : ''}).`;
  const btn = document.getElementById('bulk-remove-confirm');
  if (btn) btn.disabled = copies === 0;
}

function closeBulkRemove() {
  document.getElementById('bulk-remove-modal')?.classList.add('hidden');
}

async function confirmBulkRemove() {
  const inputs = [...document.querySelectorAll('.bulk-remove-qty')];
  const items = [];
  inputs.forEach(inp => {
    const qty = parseInt(inp.value, 10) || 0;
    const max = parseInt(inp.max, 10) || 0;
    if (qty > 0) items.push({ printing_id: Number(inp.dataset.printingId), quantity: Math.min(qty, max || qty) });
  });
  if (!items.length) return;
  const btn = document.getElementById('bulk-remove-confirm');
  if (btn) { btn.disabled = true; btn.textContent = 'Removing…'; }
  try {
    const res = await apiFetch('/api/collection/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ items }),
    });
    closeBulkRemove();
    clearBulkSelection();
    currentPage = 1;
    await loadCollection();
    loadNavStats();
    const deckNote = res.removed_from_decks ? ` Also removed from ${res.removed_from_decks} deck slot(s).` : '';
    alert(`Removed ${res.removed_copies} ${res.removed_copies === 1 ? 'copy' : 'copies'} from ${res.removed_printings} printing(s).${deckNote}`);
  } catch (e) {
    alert('Could not remove cards: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Remove selected'; }
  }
}

// ── Bulk edit (storage / finish) ────────────────────────────────────────────────
function selectedPrintings() {
  const out = [];
  for (const card of bulkSelected.values()) {
    const printings = card.printings && card.printings.length ? card.printings : [
      { id: card.id, set_code: card.set_code, collector_number: card.collector_number, foil: card.foil,
        quantity: card.quantity, storage_location: card.storage_location }
    ];
    printings.forEach(p => out.push({ ...p, name: card.name }));
  }
  return out;
}

async function openBulkEdit() {
  if (!bulkSelected.size) return;
  const list = document.getElementById('bulk-edit-list');
  if (!list) return;
  list.innerHTML = selectedPrintings().map(p => `
    <label style="display:flex; align-items:center; gap:0.5rem; font-size:0.82rem; background:rgba(255,255,255,0.03); border:1px solid rgba(255,255,255,0.06); border-radius:6px; padding:0.35rem 0.5rem;">
      <input type="checkbox" class="bulk-edit-pick" data-printing-id="${p.id}" data-qty="${p.quantity || 0}" checked style="accent-color:var(--accent);" />
      <span style="flex:1; color:#fff; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escHtml(p.name)}</span>
      <span class="badge badge-set">${escHtml(p.set_code || '—')}${p.collector_number ? ' #' + escHtml(p.collector_number) : ''}${p.foil ? ' ✦' : ''}</span>
      <span style="color:var(--text-dim); font-family:var(--font-mono);">×${p.quantity || 0}</span>
      <span style="color:var(--text-muted); width:120px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${escHtml(p.storage_location || '')}">📦 ${escHtml(p.storage_location || 'Binder')}</span>
    </label>`).join('');
  list.querySelectorAll('.bulk-edit-pick').forEach(cb => cb.addEventListener('change', updateBulkEditTotal));
  document.getElementById('bulk-edit-all').checked = true;
  document.getElementById('bulk-edit-storage-mode').value = 'keep';
  const storageInput = document.getElementById('bulk-edit-storage');
  storageInput.value = '';
  storageInput.classList.add('hidden');
  document.getElementById('bulk-edit-foil').value = '';
  updateBulkEditTotal();
  document.getElementById('bulk-edit-modal')?.classList.remove('hidden');
  // Existing boxes as suggestions
  try {
    const locations = await apiFetch('/api/collection/storage-locations');
    document.getElementById('bulk-edit-storage-list').innerHTML =
      (locations || []).map(l => `<option value="${escHtml(l)}"></option>`).join('');
  } catch (e) { /* suggestions are optional */ }
}

function bulkEditChanges() {
  const changes = {};
  const mode = document.getElementById('bulk-edit-storage-mode').value;
  if (mode === 'set') changes.storage_location = document.getElementById('bulk-edit-storage').value.trim();
  if (mode === 'clear') changes.storage_location = '';
  const foil = document.getElementById('bulk-edit-foil').value;
  if (foil) changes.foil = foil === 'true';
  return changes;
}

function updateBulkEditTotal() {
  const picks = [...document.querySelectorAll('.bulk-edit-pick')];
  const chosen = picks.filter(cb => cb.checked);
  const copies = chosen.reduce((a, cb) => a + (parseInt(cb.dataset.qty, 10) || 0), 0);
  const all = document.getElementById('bulk-edit-all');
  if (all) { all.checked = chosen.length === picks.length; all.indeterminate = chosen.length > 0 && chosen.length < picks.length; }
  const changes = bulkEditChanges();
  const parts = [];
  if ('storage_location' in changes) parts.push(changes.storage_location ? `move to “${changes.storage_location}”` : 'clear storage');
  if ('foil' in changes) parts.push(changes.foil ? 'foil' : 'non-foil');
  const totalEl = document.getElementById('bulk-edit-total');
  if (totalEl) totalEl.textContent = parts.length
    ? `Will ${parts.join(', ')} for ${copies} ${copies === 1 ? 'copy' : 'copies'} in ${chosen.length} printing${chosen.length !== 1 ? 's' : ''}.`
    : 'Choose at least one change.';
  const btn = document.getElementById('bulk-edit-confirm');
  const storageMissing = document.getElementById('bulk-edit-storage-mode').value === 'set' && !changes.storage_location;
  if (btn) btn.disabled = !parts.length || !chosen.length || storageMissing;
}

function closeBulkEdit() {
  document.getElementById('bulk-edit-modal')?.classList.add('hidden');
}

async function confirmBulkEdit() {
  const ids = [...document.querySelectorAll('.bulk-edit-pick')].filter(cb => cb.checked).map(cb => Number(cb.dataset.printingId));
  const changes = bulkEditChanges();
  if (!ids.length || !Object.keys(changes).length) return;
  const btn = document.getElementById('bulk-edit-confirm');
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const res = await apiFetch('/api/collection/bulk-edit', { method: 'POST', body: JSON.stringify({ ids, ...changes }) });
    closeBulkEdit();
    clearBulkSelection();
    await populateDeckFilter();  // first: the filtered box may be empty now
    currentPage = 1;
    await loadCollection();
    loadNavStats();
    const mergedNote = res.merged ? ` ${res.merged} duplicate row${res.merged !== 1 ? 's were' : ' was'} merged.` : '';
    alert(`Updated ${res.copies} ${res.copies === 1 ? 'copy' : 'copies'} in ${res.updated} printing${res.updated !== 1 ? 's' : ''}.${mergedNote}`);
  } catch (e) {
    alert('Could not update cards: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Apply changes'; }
  }
}

// ── Bulk add to deck ─────────────────────────────────────────────────────────────
async function openBulkDeck() {
  if (!bulkSelected.size) return;
  const select = document.getElementById('bulk-deck-select');
  const result = document.getElementById('bulk-deck-result');
  const btn = document.getElementById('bulk-deck-confirm');
  result.textContent = '';
  btn.disabled = true;
  btn.textContent = `Add ${bulkSelected.size} card${bulkSelected.size !== 1 ? 's' : ''}`;
  select.innerHTML = '<option value="">Loading decks…</option>';
  document.getElementById('bulk-deck-modal')?.classList.remove('hidden');
  try {
    const decks = await apiFetch('/api/decks');
    if (!decks.length) {
      select.innerHTML = '<option value="">No decks yet</option>';
      result.textContent = 'Create a deck on the Decks page first.';
      return;
    }
    select.innerHTML = decks.map(d => `<option value="${d.id}">${escHtml(d.name)} (${escHtml(d.format || '')})</option>`).join('');
    btn.disabled = false;
  } catch (e) {
    select.innerHTML = '<option value="">Could not load decks</option>';
  }
}

function closeBulkDeck() {
  document.getElementById('bulk-deck-modal')?.classList.add('hidden');
}

async function confirmBulkDeck() {
  const deckId = document.getElementById('bulk-deck-select').value;
  if (!deckId) return;
  const sideboard = document.getElementById('bulk-deck-section').value === 'side';
  const btn = document.getElementById('bulk-deck-confirm');
  const result = document.getElementById('bulk-deck-result');
  btn.disabled = true;
  const added = [], already = [], rejected = [];
  try {
    const deck = await apiFetch(`/api/decks/${deckId}`);
    const inDeck = new Set((deck.cards || []).map(c => c.name));
    const cards = [...bulkSelected.values()];
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      btn.textContent = `Adding ${i + 1} / ${cards.length}…`;
      if (inDeck.has(card.name)) { already.push(card.name); continue; }
      try {
        await apiFetch(`/api/decks/${deckId}/cards`, {
          method: 'POST',
          body: JSON.stringify({ name: card.name, quantity: 1, is_sideboard: sideboard }),
        });
        added.push(card.name);
      } catch (e) {
        rejected.push(`${card.name}: ${e.message}`);
      }
    }
  } catch (e) {
    result.textContent = 'Could not load the deck: ' + e.message;
    btn.disabled = false;
    btn.textContent = 'Add cards';
    return;
  }
  const lines = [`✅ Added ${added.length} card${added.length !== 1 ? 's' : ''} to “${document.getElementById('bulk-deck-select').selectedOptions[0]?.textContent || 'deck'}”.`];
  if (already.length) lines.push(`Already in the deck (skipped): ${already.join(', ')}`);
  if (rejected.length) lines.push(`⚠️ Not added:\n${rejected.join('\n')}`);
  result.textContent = lines.join('\n\n');
  btn.textContent = 'Done';
  if (added.length) { loadCollection(); }
}

function initCollectionPage() {
  loadNavStats();
  populateDeckFilter();
  updateViewModeUI();

  // Bulk edit / add to deck wiring
  document.getElementById('btn-bulk-edit')?.addEventListener('click', openBulkEdit);
  document.getElementById('bulk-edit-close')?.addEventListener('click', closeBulkEdit);
  document.getElementById('bulk-edit-cancel')?.addEventListener('click', closeBulkEdit);
  document.getElementById('bulk-edit-modal')?.addEventListener('click', (e) => { if (e.target.id === 'bulk-edit-modal') closeBulkEdit(); });
  document.getElementById('bulk-edit-confirm')?.addEventListener('click', confirmBulkEdit);
  document.getElementById('bulk-edit-all')?.addEventListener('change', (e) => {
    document.querySelectorAll('.bulk-edit-pick').forEach(cb => { cb.checked = e.target.checked; });
    updateBulkEditTotal();
  });
  document.getElementById('bulk-edit-storage-mode')?.addEventListener('change', (e) => {
    const input = document.getElementById('bulk-edit-storage');
    input.classList.toggle('hidden', e.target.value !== 'set');
    if (e.target.value === 'set') input.focus();
    updateBulkEditTotal();
  });
  ['bulk-edit-storage', 'bulk-edit-foil'].forEach(id => {
    document.getElementById(id)?.addEventListener('input', updateBulkEditTotal);
    document.getElementById(id)?.addEventListener('change', updateBulkEditTotal);
  });
  document.getElementById('btn-bulk-deck')?.addEventListener('click', openBulkDeck);
  document.getElementById('bulk-deck-close')?.addEventListener('click', closeBulkDeck);
  document.getElementById('bulk-deck-cancel')?.addEventListener('click', closeBulkDeck);
  document.getElementById('bulk-deck-modal')?.addEventListener('click', (e) => { if (e.target.id === 'bulk-deck-modal') closeBulkDeck(); });
  document.getElementById('bulk-deck-confirm')?.addEventListener('click', confirmBulkDeck);

  // Bulk remove wiring
  document.getElementById('select-all-cards')?.addEventListener('change', (e) => {
    if (e.target.checked) selectAllOnPage();
    else clearBulkSelection();
  });
  document.getElementById('btn-select-all-page')?.addEventListener('click', selectAllOnPage);
  document.getElementById('btn-select-all-filter')?.addEventListener('click', selectAllMatchingFilter);
  document.getElementById('btn-bulk-remove')?.addEventListener('click', openBulkRemove);
  document.getElementById('btn-bulk-clear')?.addEventListener('click', clearBulkSelection);
  document.getElementById('bulk-remove-close')?.addEventListener('click', closeBulkRemove);
  document.getElementById('bulk-remove-cancel')?.addEventListener('click', closeBulkRemove);
  document.getElementById('bulk-remove-modal')?.addEventListener('click', (e) => { if (e.target.id === 'bulk-remove-modal') closeBulkRemove(); });
  document.getElementById('bulk-remove-confirm')?.addEventListener('click', confirmBulkRemove);

  // Table view defaults to 250 per page
  const perPageEl = document.getElementById('filter-per-page');
  if (perPageEl && viewMode === 'table') {
    perPageEl.value = '250';
  }

  loadCollection();

  // View toggle button
  const toggleBtn = document.getElementById('btn-toggle-view');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      viewMode = viewMode === 'table' ? 'grid' : 'table';
      localStorage.setItem('mtg_view_mode', viewMode);
      if (viewMode === 'table' && perPageEl && perPageEl.value === '60') {
        perPageEl.value = '250';
      }
      updateViewModeUI();
      currentPage = 1;
      loadCollection();
    });
  }

  // Debounced search
  document.getElementById('search-q').addEventListener('input', () => {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => { currentPage = 1; loadCollection(); }, 350);
  });

  // Instant filter changes
  ['filter-deck','filter-color','filter-rarity','filter-foil','filter-sort','filter-order','filter-per-page'].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('change', () => {
        currentPage = 1; loadCollection();
      });
    }
  });

  // Clickable column headers (high/low toggle, synced to dropdowns)
  document.querySelectorAll('.sortable-th').forEach(th => {
    th.addEventListener('click', () => {
      const field = th.dataset.sort;
      if (!field) return;
      const sortEl = document.getElementById('filter-sort');
      const orderEl = document.getElementById('filter-order');
      if (!sortEl || !orderEl) return;
      if (sortEl.value === field) {
        orderEl.value = orderEl.value === 'asc' ? 'desc' : 'asc';
      } else {
        sortEl.value = field;
        orderEl.value = 'asc';
      }
      currentPage = 1;
      loadCollection();
    });
  });

  document.getElementById('btn-clear-filters').addEventListener('click', () => {
    document.getElementById('search-q').value = '';
    const deckFilter = document.getElementById('filter-deck');
    if (deckFilter) deckFilter.value = '';
    document.getElementById('filter-color').value = '';
    document.getElementById('filter-rarity').value = '';
    document.getElementById('filter-foil').value = '';
    document.getElementById('filter-sort').value = 'name';
    const orderEl = document.getElementById('filter-order');
    if (orderEl) orderEl.value = 'asc';
    currentPage = 1;
    loadCollection();
  });
}

function updateSortIndicators(sortBy, sortOrder) {
  document.querySelectorAll('.sortable-th').forEach(th => {
    const ind = th.querySelector('.sort-indicator');
    if (!ind) return;
    if (th.dataset.sort === sortBy) {
      ind.textContent = sortOrder === 'desc' ? ' ↓' : ' ↑';
      th.classList.add('sort-active');
    } else {
      ind.textContent = '';
      th.classList.remove('sort-active');
    }
  });
}

let collectionRequest = 0;  // ignore responses that arrive after a newer request

async function loadCollection() {
  const reqId = ++collectionRequest;
  const grid = document.getElementById('card-grid');
  const tableBody = document.getElementById('card-table-body');
  if (grid) grid.innerHTML = '<div class="loading-state">Scanning collection databanks…</div>';
  if (tableBody) tableBody.innerHTML = '<tr><td colspan="12" style="text-align:center;padding:2.5rem;color:var(--cyan);font-family:var(--font-mono);">Scanning collection databanks…</td></tr>';

  const perPageVal = parseInt(document.getElementById('filter-per-page')?.value || (viewMode === 'table' ? '250' : '60'), 10);
  const deckVal = document.getElementById('filter-deck')?.value || '';
  const sortBy = document.getElementById('filter-sort')?.value || 'name';
  const sortOrder = document.getElementById('filter-order')?.value === 'desc' ? 'desc' : 'asc';
  updateSortIndicators(sortBy, sortOrder);

  const params = new URLSearchParams({
    q:        document.getElementById('search-q').value.trim(),
    in_deck:  deckVal,
    color:    document.getElementById('filter-color').value,
    rarity:   document.getElementById('filter-rarity').value,
    foil:     document.getElementById('filter-foil').value,
    sort:     sortBy,
    order:    sortOrder,
    page:     currentPage,
    per_page: perPageVal,
  });

  try {
    const data = await apiFetch(`/api/collection?${params}`);
    if (reqId !== collectionRequest) return;
    renderGrid(data);
  } catch (e) {
    if (reqId !== collectionRequest) return;
    const errHtml = `<div class="empty-state"><span class="empty-icon">⚠️</span>Error: ${escHtml(e.message)}</div>`;
    if (grid) grid.innerHTML = errHtml;
    if (tableBody) tableBody.innerHTML = `<tr><td colspan="12" style="text-align:center;padding:2rem;color:var(--pink);">Error: ${escHtml(e.message)}</td></tr>`;
  }
}

function renderGrid(data) {
  const grid = document.getElementById('card-grid');
  const tableBody = document.getElementById('card-table-body');
  const count = document.getElementById('result-count');
  const uniqueCount = (data.total_unique ?? data.total ?? 0).toLocaleString();
  const totalCount = (data.total_quantity ?? data.total ?? 0).toLocaleString();
  count.textContent = `${totalCount} cards (${uniqueCount} unique)`;
  lastCollectionCards = data.cards || [];

  updateViewModeUI();

  if (data.cards.length === 0) {
    const emptyHtml = `<div class="empty-state">
      <span class="empty-icon">🛸</span>
      No cards found in databanks. Try adjusting your filters or <a href="/import">import some cards</a>.
    </div>`;
    if (grid) grid.innerHTML = emptyHtml;
    if (tableBody) tableBody.innerHTML = `<tr class="table-empty-row"><td colspan="12" class="table-empty-cell"><div class="empty-state"><span class="empty-icon">🛸</span>No cards found in databanks. Try adjusting your filters or <a href="/import">import some cards</a>.</div></td></tr>`;
    document.getElementById('pagination').classList.add('hidden');
    return;
  }

  // ── Render Spreadsheet Table Mode ──────────────────────────────────────────
  if (tableBody) {
    tableBody.innerHTML = data.cards.map(card => {
      const decks = card.decks || [];
      let deckBadges = '';
      if (decks.length >= 2) {
        deckBadges += `<span class="badge badge-sorting" title="SORTING Shared staple in ${decks.length} decks">⚡ SORTING (${decks.length})</span> `;
      }
      if (decks.length > 0) {
        deckBadges += decks.map(d => `<span class="badge badge-storage" title="Assigned to ${escHtml(d.name)}">🗂️ ${escHtml(d.name)}</span>`).join(' ');
      } else if (card.storage_location) {
        deckBadges += `<span class="badge badge-storage">📦 ${escHtml(card.storage_location)}</span>`;
      } else {
        deckBadges += `<span class="badge badge-storage" style="opacity:0.4;">📦 Binder</span>`;
      }

      const setsTxt = (card.sets && card.sets.length) ? card.sets.join(' + ') : (card.set_code || '—');
      const printingsCount = card.printings_count || 1;
      const printingsBadge = printingsCount > 1
        ? `<span class="badge badge-printings" title="${printingsCount} printings: ${escHtml(setsTxt)}">${printingsCount} printings</span>`
        : '';

      return `
        <tr data-id="${card.id}" title="Click to view full card rulings and market pricing breakdown">
          <td class="text-center"><input type="checkbox" class="bulk-select" data-name="${escHtml(card.name)}" ${bulkSelected.has(card.name) ? 'checked' : ''} title="Select for bulk edit, add to deck or remove" style="transform:scale(1.2); accent-color:var(--accent);" /></td>
          <td class="text-center"><span class="badge badge-qty">×${card.quantity}</span></td>
          <td>
            <div class="table-card-name" title="${escHtml(card.name)}">
              ${favouriteButton(card.name)}
              <span class="table-card-name-text">${escHtml(card.name)}</span>
              ${card.foil ? '<span class="badge badge-foil" title="Foil">✦</span>' : ''}
              ${printingsBadge}
            </div>
          </td>
          <td><span class="table-mana">${formatManaCost(card.mana_cost)}</span></td>
          <td class="col-type-td"><span class="table-type" title="${escHtml(card.type_line || '')}">${escHtml(card.type_line || '—')}</span></td>
          <td class="text-center"><span class="badge badge-set">${escHtml(setsTxt)}</span></td>
          <td class="text-center"><span class="badge badge-rarity rarity-${card.rarity}">${capitalize(card.rarity || '—')}</span></td>
          <td class="text-center col-foil">${card.foil ? '<span class="badge badge-foil">Foil</span>' : '<span style="color:var(--text-dim);">—</span>'}</td>
          <td class="col-storage"><span class="badge badge-storage">${escHtml(card.storage_location || 'Binder')}</span></td>
          <td><div class="table-decks-cell">${deckBadges}</div></td>
          <td class="table-price" style="text-align:right; font-family:var(--font-mono);">${card.price_usd_fmt || '—'}</td>
          <td class="table-price" style="text-align:right; font-family:var(--font-mono); color:var(--gold); font-weight:600;">${card.price_cad_fmt || '—'}</td>
        </tr>
      `;
    }).join('');

    tableBody.querySelectorAll('tr[data-id]').forEach(row => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('.bulk-select')) return;
        const id = row.dataset.id;
        const card = data.cards.find(c => c.id == id);
        if (card) openCardModal(card);
      });
    });
    tableBody.querySelectorAll('.bulk-select').forEach(cb => {
      cb.addEventListener('change', (e) => {
        e.stopPropagation();
        const card = data.cards.find(c => c.name === cb.dataset.name);
        if (card) toggleBulkSelection(card, cb.checked);
      });
      cb.addEventListener('click', (e) => e.stopPropagation());
    });
    syncSelectAllCheckbox();
  }

  // ── Render Visual Card Grid Mode ───────────────────────────────────────────
  if (grid) {
    grid.innerHTML = data.cards.map(card => {
      const decks = card.decks || [];
      const isSorting = decks.length >= 2;
      const printingsCount = card.printings_count || 1;
      return `
        <div class="card-tile" data-id="${card.id}" title="${escHtml(card.name)}">
          <div class="card-tile-select" style="position:absolute; top:6px; left:6px; z-index:2;">
            <input type="checkbox" class="bulk-select" data-name="${escHtml(card.name)}" ${bulkSelected.has(card.name) ? 'checked' : ''} title="Select for bulk edit, add to deck or remove" onclick="event.stopPropagation()" style="transform:scale(1.3); accent-color:var(--accent); background:rgba(0,0,0,0.5);" />
          </div>
          ${favouriteButton(card.name, 'card-tile-favourite')}
          <img src="${card.image_uri || ''}"
               alt="${escHtml(card.name)}"
               loading="lazy"
               onerror="this.style.display='none'" />
          <div class="card-tile-info">
            <div>
              <div class="card-tile-header">
                <div class="card-tile-name">${escHtml(card.name)}</div>
                ${card.mana_cost ? `<span class="card-tile-mana">${formatManaCost(card.mana_cost)}</span>` : ''}
              </div>
              ${card.type_line ? `<div class="card-tile-type">${escHtml(card.type_line)}</div>` : ''}
            </div>
            <div class="card-tile-meta">
              <span class="badge badge-qty">×${card.quantity}</span>
              ${printingsCount > 1 ? `<span class="badge badge-printings" title="${printingsCount} printings: ${escHtml((card.sets || []).join(' + '))}">${printingsCount} printings</span>` : ``}
              ${card.foil ? '<span class="badge badge-foil">✦ Foil</span>' : ''}
              ${card.set_code ? `<span class="badge badge-set">${escHtml(card.set_code)}</span>` : ''}
              ${card.rarity ? `<span class="badge badge-rarity rarity-${card.rarity}">${card.rarity[0].toUpperCase()}</span>` : ''}
              ${isSorting ? `<span class="badge badge-sorting" title="SORTING Shared staple in ${decks.length} decks">⚡ SORTING (${decks.length})</span>` : ''}
            </div>
            <div class="card-tile-price" style="display:flex; justify-content:space-between; align-items:center; margin-top:6px; padding-top:4px; border-top:1px solid rgba(255,255,255,0.08); font-family:var(--font-mono); font-size:0.8rem;">
              <span style="color:#fff;">${card.price_usd_fmt || '—'}</span>
              <span style="color:var(--gold); font-weight:600;">${card.price_cad_fmt || '—'} CAD</span>
            </div>
          </div>
        </div>
      `;
    }).join('');

    grid.querySelectorAll('.card-tile').forEach(tile => {
      tile.addEventListener('click', (e) => {
        if (e.target.closest('.bulk-select')) return;
        const id = tile.dataset.id;
        const card = data.cards.find(c => c.id == id);
        if (card) openCardModal(card);
      });
    });
    grid.querySelectorAll('.bulk-select').forEach(cb => {
      cb.addEventListener('change', (e) => {
        e.stopPropagation();
        const card = data.cards.find(c => c.name === cb.dataset.name);
        if (card) toggleBulkSelection(card, cb.checked);
      });
      cb.addEventListener('click', (e) => e.stopPropagation());
    });
    syncSelectAllCheckbox();
  }

  renderPagination(data);
}

function renderPagination(data) {
  const pg = document.getElementById('pagination');
  if (data.pages <= 1) { pg.classList.add('hidden'); return; }
  pg.classList.remove('hidden');

  const p = data.page;
  const total = data.pages;
  let html = '';

  html += `<button class="page-btn" ${p <= 1 ? 'disabled' : ''} onclick="goToPage(${p-1})">←</button>`;

  // Show page numbers around current page
  for (let i = Math.max(1, p - 2); i <= Math.min(total, p + 2); i++) {
    html += `<button class="page-btn ${i === p ? 'current' : ''}" onclick="goToPage(${i})">${i}</button>`;
  }

  html += `<button class="page-btn" ${p >= total ? 'disabled' : ''} onclick="goToPage(${p+1})">→</button>`;
  pg.innerHTML = html;
}

function goToPage(page) {
  currentPage = page;
  loadCollection();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ── Import page ───────────────────────────────────────────────────────────────
function initImportPage() {
  loadNavStats();

  // Tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tabId = btn.dataset.tab;
      document.getElementById('tab-collection').classList.toggle('hidden', tabId !== 'collection');
      document.getElementById('tab-deck').classList.toggle('hidden', tabId !== 'deck');
    });
  });

  // Load a CSV / text file into the collection textarea
  document.getElementById('col-file')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    const info = document.getElementById('col-file-info');
    if (!file) return;
    try {
      const text = await file.text();
      document.getElementById('col-text').value = text;
      const lines = text.split(/\r?\n/).filter(l => l.trim()).length;
      if (info) info.textContent = `${file.name} · ${lines.toLocaleString()} lines loaded`;
    } catch (err) {
      if (info) info.textContent = `Could not read ${file.name}: ${err.message}`;
    }
    e.target.value = '';  // allow re-loading the same file
  });

  // Collection import: preview first, then confirm
  document.getElementById('btn-import-collection').addEventListener('click', previewCollectionImport);

  // Deck import
  document.getElementById('btn-import-deck').addEventListener('click', async (e) => {
    // A quick answer can re-enable the button before the second click of a double click
    if (e.detail > 1) return;
    const btn  = document.getElementById('btn-import-deck');
    const text = document.getElementById('deck-text').value.trim();
    const name = document.getElementById('deck-name').value.trim();
    const result = document.getElementById('deck-result');
    if (!text) { showResult(result, 'error', 'Please paste a decklist or Archidekt link.'); return; }
    if (!name && !text.includes('archidekt.com')) { showResult(result, 'error', 'Please enter a deck name (or paste an Archidekt link).'); return; }

    btn.disabled = true;
    btn.textContent = 'Importing… (resolving cards via Scryfall)';
    result.classList.add('hidden');
    const sent = readImportFields('deck');

    try {
      const syncCol = document.getElementById('deck-sync-collection')?.checked ?? true;
      const deckStorage = document.getElementById('deck-storage')?.value?.trim() || '';

      const data = await apiFetch('/api/import/deck', {
        method: 'POST',
        body: JSON.stringify({
          text,
          name,
          format:             (document.getElementById('deck-format').value || '').trim() || 'Commander',
          description:        document.getElementById('deck-desc').value,
          add_to_collection:  syncCol,
          storage:            deckStorage,
        }),
      });
      const deckDisplayName = data.deck_name || name || 'Deck';
      const errList = data.errors.length
        ? `<ul>${data.errors.map(e => `<li>${escHtml(e)}</li>`).join('')}</ul>` : '';
      showResult(result, data.skipped > 0 ? 'error' : 'success',
        `✅ Deck "<strong>${escHtml(deckDisplayName)}</strong>" imported with <strong>${data.imported}</strong> cards.` +
        (syncCol ? ` Cards have been added to your collection.` : '') +
        ` <a href="/decks">View decks →</a> or <a href="/collection">View collection →</a>` +
        (data.skipped > 0 ? `<br>⚠️ ${data.skipped} card(s) not found:${errList}` : '') +
        importNoteList(data.substitutions, 'imported as a different printing')
      );
      // Even with cards not found: the deck exists, so importing again would make a second one
      clearImportFields(sent);
      loadNavStats();
    } catch (e) {
      showResult(result, 'error', `Error: ${escHtml(e.message)}`);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Import Deck';
    }
  });
}

// The fields emptied once a tab's import has gone through
const IMPORT_FIELDS = {
  collection: ['col-text', 'col-file', 'col-file-info', 'col-storage'],
  deck: ['deck-text', 'deck-name', 'deck-desc', 'deck-storage'],
};

// col-file-info is a label, so it has text where the others have a value
const fieldProp = (el) => ('value' in el ? 'value' : 'textContent');

function readImportFields(tab) {
  return Object.fromEntries(IMPORT_FIELDS[tab].map(id => {
    const el = document.getElementById(id);
    return [id, el[fieldProp(el)]];
  }));
}

// Only fields still holding what was sent: anything entered while the import ran is kept
function clearImportFields(sent) {
  for (const [id, value] of Object.entries(sent)) {
    const el = document.getElementById(id);
    if (el[fieldProp(el)] === value) el[fieldProp(el)] = '';
  }
}

// Collapsible, scrollable list of import notes ('' when there are none)
function importNoteList(items, label) {
  if (!items || !items.length) return '';
  return `<details style="margin-top:0.6rem;" ${items.length <= 20 ? 'open' : ''}>
    <summary style="cursor:pointer;">⚠️ ${items.length.toLocaleString()} ${label}</summary>
    <ul style="max-height:240px;overflow-y:auto;">${items.map(i => `<li>${escHtml(i)}</li>`).join('')}</ul>
  </details>`;
}

async function previewCollectionImport() {
  const btn = document.getElementById('btn-import-collection');
  const result = document.getElementById('col-result');
  const payload = {
    text: document.getElementById('col-text').value.trim(),
    storage: document.getElementById('col-storage').value.trim(),
  };
  if (!payload.text) { showResult(result, 'error', 'Please paste a card list or load a CSV.'); return; }

  const sent = readImportFields('collection');
  btn.disabled = true;
  btn.textContent = 'Looking up cards… (large files take a minute or two)';
  result.classList.add('hidden');
  try {
    const data = await apiFetch('/api/import/collection', {
      method: 'POST',
      body: JSON.stringify({ ...payload, preview: true }),
    });
    renderImportPreview(result, data, payload, sent);
  } catch (e) {
    showResult(result, 'error', `Error: ${escHtml(e.message)}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Preview Import';
  }
}

function renderImportPreview(result, data, payload, sent) {
  const n = (v) => (v || 0).toLocaleString();
  const copies = (v) => `${n(v)} ${v === 1 ? 'copy' : 'copies'}`;
  const notes =
    (data.wishlist_skipped ? `<p>📝 ${n(data.wishlist_skipped)} wishlist row(s) ignored (cards you don't own).</p>` : '') +
    importNoteList(data.errors, 'row(s) can\'t be imported') +
    importNoteList(data.substitutions, 'row(s) will be imported as a different printing');

  if (!data.total) { showResult(result, 'error', `Nothing to import.${notes}`); return; }

  const button = (mode, label, cls) => `<button type="button" class="btn ${cls}" data-import-mode="${mode}">${label}</button>`;
  let owned = '';
  let buttons = button('add', `Import ${copies(data.total)}`, 'btn-primary');
  if (data.already_owned) {
    owned = `<p>⚠️ You already have <strong>${n(data.already_owned)}</strong> of these. If this file is your whole collection,
      add only the missing ones. If these are new cards, add them all.</p>`;
    buttons = (data.missing ? button('missing', `Add only the ${n(data.missing)} missing`, 'btn-primary') : '') +
      button('add', `Add all ${n(data.total)}`, 'btn-ghost');
  }
  showResult(result, data.already_owned || data.skipped || data.substitutions.length ? 'error' : 'success',
    `<strong>Preview: nothing saved yet.</strong>
     <p>Found ${copies(data.total)} in ${n(data.rows)} row(s).</p>${owned}${notes}
     <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-top:0.9rem;">${buttons}
       <button type="button" class="btn btn-ghost" data-import-cancel>Cancel</button></div>`);
  result.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  result.querySelector('[data-import-cancel]').addEventListener('click', () => result.classList.add('hidden'));
  result.querySelectorAll('[data-import-mode]').forEach(b => {
    b.addEventListener('click', () => confirmCollectionImport(result, { ...payload, mode: b.dataset.importMode }, sent));
  });
}

async function confirmCollectionImport(result, payload, sent) {
  result.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    const data = await apiFetch('/api/import/collection', { method: 'POST', body: JSON.stringify(payload) });
    showResult(result, 'success',
      `✅ Imported <strong>${data.imported.toLocaleString()}</strong> ${data.imported === 1 ? 'copy' : 'copies'}. <a href="/collection">View collection →</a>` +
      importNoteList(data.errors, 'row(s) could not be imported') +
      importNoteList(data.substitutions, 'row(s) matched a different printing'));
    // Nothing added: keep the list so it can be fixed
    if (data.imported > 0) clearImportFields(sent);
    loadNavStats();
  } catch (e) {
    showResult(result, 'error', `Error: ${escHtml(e.message)}`);
  }
}

function showResult(el, type, html) {
  el.className = `import-result ${type}`;
  el.innerHTML = html;
  el.classList.remove('hidden');
}

// ── Utilities ─────────────────────────────────────────────────────────────────
function escHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

// Deck-list group for a type line. Order matters: "Artifact Creature" → Creature,
// "Artifact Land" → Land.
function primaryType(typeLine) {
  const order = ['Planeswalker', 'Battle', 'Creature', 'Land', 'Instant', 'Sorcery',
                 'Artifact', 'Enchantment'];
  for (const t of order) {
    if (typeLine.includes(t)) return t;
  }
  return 'Other';
}
