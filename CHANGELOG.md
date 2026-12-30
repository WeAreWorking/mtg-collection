# Changelog

## 2026-12-29: Search by card text and colour

### Added
- **Card text search** in the card finder: switch from **Name/type** to **Card text** to find cards with every word in their text, or an exact "quoted phrase". Each result shows the lines that matched.
- **Colour filter** in the finder's Search tab: any of the five colours, **Includes** or **Exactly**, or colourless.
- With **Add to: 👑 Commander**, the search lists only cards that can be a commander, with their colours.
- A note when a search reaches the 60 cards it can list.

## 2026-12-29: Needs sharing counts printings

### Fixed
- **Needs sharing** left out basic lands and other cards you own in several printings, because it added up every copy of a card. It now counts each printing and finish on its own, shows which printing it is, and remembers the real card's deck per printing.
  - New `printing_homes` table (created automatically). Homes in `card_homes` are still used for cards you own in one printing. `POST /api/sharing/home` now also needs `scryfall_id` and `foil`.

## 2026-12-29: Reuse order

### Added
- **Reuse order** on the Decks page: a list of your decks with ↑ and ↓. Adding, swapping in and the picture window take printings from the first deck, then the next, and free copies last. Until you change it, the oldest deck is first.
- **Fill N empty slots** in the card finder sets the number to what the deck is missing. The button on a card then says how many it adds.

### Changed
- The reuse order replaces "the printing most decks use first".

## 2026-12-29: Choosing printings by picture

### Added
- **Pictures of your printings.** In Edit Deck and the card finder, the printing menu is now a button that opens a window with a picture of every printing you own, the copies you own and the decks that use each one. Click a picture to choose it.
- **Several copies at once.** Adding or swapping in more than one copy in the card finder fills up from several printings: first those your other decks use, then free ones. If you chose a printing, that one is used up first. One Undo takes them all back.
- **♥ Favourite label** on favourites in the finder's Search and Recommended tabs.

### Changed
- "How many" for a row with several copies is now in that window, and starts at 1.
- The finder suggests a printing your other decks already use, so that cards are shared and the rest stay free. It says which decks use the one shown.
- The picture window lists the current printing first, then those in other decks, then free ones. Printings with no copies left for this deck come last.
- **One deck can't use more of a printing than you own**, all sections together. Different decks can still share the same copies. Decks that are already over can only go down, and undo always works.

### Fixed
- The finder showed the storage box (`@ Deck: …`) as if it were the deck using a printing. Boxes don't change when a deck does, so it was wrong after a switch. Boxes named after a deck are no longer shown there.
- For a card already in the deck, the finder showed the first printing you own instead of the deck's, and choosing another did nothing. It now changes the deck.
- The finder could list a printing twice, once per storage box, or leave some out.

## 2026-12-28: Favourites

### Added
- **♥ Favourites.** Mark a card with the heart on the Collection page, in the card window or in the card finder. A favourite covers every printing of the card and is shared by all decks.
- **♥ Favourites tab** in the card finder, with the favourites in the commander's colours. Untick **Legal only** for the rest. Decks without a commander show all of them.
- **♥ Favourites** in the deck filter on the Collection page.
- New `favourites` table (created automatically), new endpoints `GET` and `POST /api/favourites`, and `favourites=1` for `/api/collection/search`.

### Changed
- In spreadsheet view, the foil and printings badges are below the card name.

## 2026-12-27: Needs sharing

### Added
- **⚡ Needs sharing** on the Decks page: cards that more decks use than you own copies of, with the deck holding the real card and the decks that need a stand-in. **Move real card here** changes which deck has it.
  - A card starts in the deck whose `Deck: <name>` storage box holds it, otherwise in the deck that had it first. It stays there until you move it, whatever you edit in the decks.
  - New `card_homes` table (created automatically), new endpoints `GET /api/sharing` and `POST /api/sharing/home`.

## 2026-12-27: Edit Deck and undo

### Added
- **✏️ Edit Deck.** Opening a deck now only shows it. Editing has its own view, with the deck on one side and a card finder on the other.
- **⇄ Replace.** Swaps a card for another one you own, in the same section. If the new card isn't allowed, nothing changes. For several copies it asks how many. Replacing a land lists lands first.
- **Printing menu.** Switch a card in a deck to another printing or finish you own.
- **Undo.** Every card change in a deck shows a pop-up for 15 seconds (`− Cancel  + Counterspell`). Pop-ups stay when you change pages or reload, and can be undone in any order unless a later change depends on it. Adding cards from the Collection page and importing a deck have no undo.
- Decks remember each card's finish.
- A Commander deck without a commander offers the legendary creatures already in it.
- The finder labels cards that are already in the deck or used by other decks. Cards outside the commander's colours are flagged in the deck.
- New endpoints `POST /api/decks/<id>/cards/<card_id>/swap` and `POST /api/decks/<id>/undo`.

### Changed
- Each printing of a card has its own row in a deck, so basic lands can be edited one printing at a time.
- Removing a card from a deck no longer asks first. Deleting a deck moved to the bottom of Edit Deck, and its confirmation starts on No.
- A Commander deck can't get a second copy of a card, except basic lands and cards whose text allows it.
- New decks open in Edit Deck.
- The import form is cleared after a successful import.
- On screens under 900 px, the navbar wraps and scrolls away with the page.

### Fixed
- Adding a card or moving it between sections could replace the printing already there.
- A deck import in which no card was found created an empty deck. It now creates nothing and lists the cards.

### Upgrade notes
- Back up `collection.db` before updating. Going back to the old version doesn't undo the combined deck rows described below.
- On first start, deck cards get a finish: foil if every copy you own of that printing is foil, otherwise non-foil. Decks didn't record it before, so a printing you own in both finishes becomes non-foil. Switch copies to foil with the printing menu.
- Deck rows with the same printing, finish and section are combined. Deck totals don't change, and neither does the collection.

## 2026-12-27: Safer collection imports

### Added
- **Import preview.** Collection imports show what will be added before anything is saved: copies found, copies you already own, rows that can't be imported, and rows that will come in as a different printing.
- **Add only the missing copies.** For re-importing a full export: copies are counted per printing and finish across all storage locations, so cards moved to another box aren't added again. Quantities are never lowered.

### Fixed
- ManaBox wishlist rows (`Binder Type` = `list`) were imported as owned cards. They are now skipped.
- When the exact printing wasn't found, another printing of the card was saved without saying so. All ways of finding the exact printing are now tried first, and any substitution is listed (deck imports too).
- If Scryfall is down, imports and price refreshes stop with a message and change nothing, instead of guessing printings.
- Scryfall requests now follow its limit of 2 per second for bulk lookups, and wait when asked to slow down.
- A price refresh could give a printing the price of another printing of the same card.
- Card names containing quotes (`"Ach! Hans, Run!"`) were misread from CSVs, and their checkbox on the SORTING page didn't work.
- Reversible cards (Secret Lair) were stored as "Name // Name" without a type, so they didn't match decks. Existing ones are renamed on startup; a price refresh fills in their type.
- Companions were imported as commanders. They now go to the sideboard.
- The collection filter jumped back to "All" after a bulk edit while the list stayed filtered.
- Invalid quantities such as `inf` or `0` are listed as errors.

### Changed
- `POST /api/import/collection` accepts `preview` and `mode` (`add` or `missing`).
- SQLAlchemy is pinned in `requirements.txt`.

## 2026-11-15: Bulk editing, condition removed, Lightly Played pricing

### Added
- **✏️ Edit selected:** move the selected cards to a storage box (or clear it), or change their finish, in one step. Every selected printing is listed and can be unticked; existing boxes are suggested. New endpoint `POST /api/collection/bulk-edit`.
- **🗂️ Add to deck:** adds one copy of each selected card to a deck's mainboard or sideboard. Cards already in the deck are skipped, and cards outside a Commander deck's colour identity are listed as not added.

### Fixed
- Setting a printing's quantity to 0 in the card window and saving deleted it without asking. It now asks first and says if these are the last copies (which also removes the card from decks).
- Moving cards into a box where the same printing and finish already existed left two separate rows. They are now merged, from both bulk edit and the card window's "Apply to all".

### Removed
- **Card condition is no longer tracked.** It is gone from the bulk-edit dialog and the API, and CSV imports ignore any Condition column. Copies of the same printing, finish and storage location are now always one row.

### Changed
- **Every card is valued as Lightly Played.** Scryfall's near-mint prices are still stored, but card prices, sorting by price and the navbar totals use 85% of them. Set `LP_PRICE_FACTOR` (e.g. `0.9`) in the container's environment to change the percentage. The card window labels prices "LP" and shows the near-mint price underneath for reference. MTGO prices are unchanged.

### Upgrade notes
- On first start, rows that differed only by condition (e.g. NM and LP copies from a ManaBox import) are merged and their quantities added together. This happens once; the `condition` column stays in the database but is no longer used.
- Collection value in the navbar drops to 85% of what it showed before (LP instead of near mint). No price refresh needed.

## 2026-11-14: Collection CSV import

### Added
- **Collection CSV import.** The Collection Import box accepts CSV exports from scanner and collection apps (ManaBox, Moxfield, Delver Lens, Dragon Shield and similar), pasted or loaded with the new **📄 Load CSV / text file…** button. A CSV is detected from its header row and columns are matched by name (comma, semicolon or tab separated).
  - `Scryfall ID`, or set code + collector number, imports the exact printing.
  - Foil/etched, condition (NM/LP/MP/HP/DMG, including names like `near_mint` or `Good`), quantity and purchase price are kept.
  - A binder / folder / location column becomes the storage location and takes priority over the Storage field.
  - Rows with a bad quantity are listed as errors instead of stopping the import.

### Fixed
- If a line's set + collector number points to a different card than its name (a typo, or a mismatched export), the card named is imported from that set instead of the card at that number.

### Performance
- Collection imports load existing rows once instead of running one query per line, which matters for imports of thousands of cards.

## 2026-11-12: Deck recommendations, bug fixes and cleanup

### Added
- **⭐ Recommendations** on the deck page: cards you own that EDHREC suggests for the deck's commander, ranked by inclusion % (EDHREC's *Top Cards*). Sort by synergy, deck count or name; filter by EDHREC list; one-click add. Supports partner commanders. Cards already in other decks are marked `⚡ in N decks`.
  - New `app/edhrec.py`, new `edhrec_cache` table (created automatically), new endpoint `GET /api/decks/<id>/recommendations`.
  - EDHREC pages are cached for 7 days; if EDHREC can't be reached, the last cached data is shown.
- Card window shows Cardmarket (EUR) and buy links for TCGplayer, Card Kingdom and Cardmarket, using the live Scryfall card.
- `CHANGELOG.md`.

### Fixed
- **Import parser cut off multi-word names without a set code** (`4 Lightning Bolt` → "Lightning", `1 Sol Ring` → "Sol"). A collector number is now only read after a set code.
- **SORTING builder had the same parser bug**, so overlaps were calculated on cut-off names. Saved SORTING decks are re-read on load; marks made on affected cards were stored under the cut-off names and appear unmarked.
- **Prices:** "Card Kingdom" was TCGplayer × 1.12 and "Cardhoarder" was the MTGO ticket price shown as USD. Both removed; prices shown are TCGplayer (USD/CAD), Cardmarket (EUR) and MTGO (tix). Etched foils now get a price.
- Colorless filter on the collection page returned nothing.
- Maybeboard cards were imported into the main deck (text import) or sideboard (Archidekt). They are now skipped.
- Deck size counted the sideboard toward 100/60/40.
- A `Commander` header without a following `Deck` header put the whole list in the commander section; a blank line now ends it.
- Archidekt export tags (`[Commander{top}]`, `[Ramp]`, `^Have,#37d67a^`) and `*E*` (etched) are parsed instead of breaking the line.
- Deck builder search filtered colour identity after taking the first 200 cards, so Commander decks could show only a few legal cards.
- Moving a card from the sideboard to the mainboard skipped the commander colour-identity check.
- SORTING deck colours followed alphabetical order instead of the deck's slot number.
- Reducing a deck card to 0 asked for confirmation twice.
- Fast typing in the collection search could show results for an older search.
- Non-numeric quantities, pages or IDs caused server errors instead of 400 responses.
- Collection imports from deck text could merge copies across different conditions.
- SORTING CSV export didn't escape quotes in card or deck names.
- **SORTING decks could share a stripe colour.** After a deck was removed, the next deck got the colour of the deck count, which another deck could already have. New decks now take the first free slot, slot numbers follow the colour (not list position), and decks are listed in slot order. Adding a deck by hand with a colour already in use asks first.
- Collector numbers in import lines (`(CMM) 50`) were ignored, so the default printing of that set was imported instead of the exact one (e.g. a borderless or showcase variant). The exact printing is now used, falling back to name + set if Scryfall doesn't know that number.
- An Archidekt URL that couldn't be fetched (private deck, typo, site down) reported "No cards found in decklist." The Import page and SORTING page now say the deck couldn't be loaded; any deck import that creates nothing returns an error instead of "imported with 0 cards".
- Archidekt cards whose primary category is excluded from the deck (`{noDeck}` in text exports, "not included in deck" on the site) were imported into the mainboard. They are now skipped like the Maybeboard. A card with no categories no longer breaks a URL import.
- Moving a card to a section that already had it (e.g. sideboard → mainboard) created a second row; the rows are now merged.
- Imports sent with `"text": null` returned a server error instead of a 400.

### Changed
- **Docker image runs Gunicorn** (1 worker, 4 threads, 300 s timeout) instead of Flask's development server. `gunicorn==23.0.0` added to `requirements.txt`. `python run.py` still works for local use.
- Adding a card to a deck takes the printing, colour identity and card data from the collection row instead of values sent by the browser.
- `POST /api/collection/bulk-delete` accepts only `{items: [{printing_id, quantity?}]}` or `{ids: [...]}`; the unused aliases and the `/api/collection/bulk-remove` route were removed.
- `/api/sorting/sync-data` no longer sends deck colours; the SORTING page assigns colour N to slot N.
- "Remove from Collection" for a multi-printing card uses one bulk request instead of one per printing.
- The navbar price refresh reports "Updated prices for X of Y printings."
- `Card.price_cardkingdom` is no longer written (column kept so existing databases still load); `Card.price_market3` holds the MTGO price in tix.

### Performance
- Collection list builds full card data only for the visible page and loads deck memberships in one query.
- Price refresh and imports send each distinct printing to Scryfall once instead of once per row.
- SORTING Pool view, bulk remove and SORTING sync use batched queries instead of one per card.
- Tables are no longer re-checked on every request; if `collection.db` is deleted while running, tables are recreated on the next failing request.

### Housekeeping
- Removed tracked `app/__pycache__/*.pyc` files (already in `.gitignore`) and the leftover `app/scratch/test_parser.py`.
- Rewrote README and PROJECT_OVERVIEW; module docstrings and comments describe current behaviour.
- Fixed TrueNAS Custom App guide typo.

### Upgrade notes
- No manual database migration needed.
- Re-import any decks or collection lists you pasted as plain text without set codes, or check them for cut-off names.
- In the SORTING builder, re-check marks on multi-word cards.
- SORTING decks are now listed in slot (colour) order. If two of your saved decks already share a colour from the old bug, remove one and add it again to give it a free slot.
- Pull the new Docker image and redeploy for Gunicorn.
