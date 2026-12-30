# MTG Collection & SORTING Deck Hub: Project Overview

A self-hosted Magic: The Gathering collection manager and deck builder for the **"one card, every deck"** approach.

---

## 1. Why it exists

Deck sites (Archidekt, Moxfield) are built around decklists, not physical copies: they don't know you own one Sol Ring that five decks share. Collection apps track copies but not shared deck pools. This app joins the two:

- **Collection:** what you physically own and where it's stored.
- **Decks:** lists built only from cards you own. Any number of decks can use the same card.
- **SORTING:** the cards in 2+ decks form the **Pool**. Each deck gets a slot and a stripe colour, and each Pool card's inner sleeve is marked with the stripes of every deck that uses it, so it can be sorted back after play.

---

## 2. Data model

| Table | One row per | Notes |
| --- | --- | --- |
| `cards` (`Card`) | printing + finish + storage location | `quantity` counts copies. Card data (oracle text, colour identity, images, prices) is cached from Scryfall. |
| `decks` (`Deck`) | deck | `format` drives the expected size: Commander 100, Draft/Sealed 40, everything else 60. |
| `deck_cards` (`DeckCard`) | printing + finish per deck section | Linked to the collection **by name**, not by row, so any owned printing satisfies the slot. The printing and `foil` say which one the deck shows. Flags: `is_commander`, `is_sideboard`. |
| `printing_homes` (`PrintingHome`) | shared printing and finish + deck holding a real copy | The highest `rank` gets the copies first. Deleted with its deck. |
| `card_homes` (`CardHome`) | the same by card name, from before printings were counted | Only read, for cards owned in one printing. |
| `favourites` (`Favourite`) | card name | Marked with ♥. Kept when the last copy leaves the collection, so it returns with a new copy. |
| `edhrec_cache` (`EdhrecCache`) | EDHREC commander page | Flattened card list as JSON plus fetch time. |

Rules:

- A deck can only contain names that exist in `cards`.
- Editing a deck never changes `cards`.
- A Commander deck holds one of each card over all sections, except basic lands and cards whose text allows more. Imported decks aren't checked.
- In Commander decks, a card can only enter the mainboard (when added, moved from the sideboard, or demoted from commander) if it fits the commanders' colour identity.
- Deleting the last copy of a name from `cards` deletes its `deck_cards` rows.
- Deck size counts commander + mainboard; the sideboard is shown separately.

Schema changes: `db.create_all()` adds new tables; `_migrate_columns()` in `app/__init__.py` adds columns that were introduced after a database was created. Card condition is not tracked: `cards.condition` is kept only so older databases load, and `_merge_condition_rows()` merges rows that differed only by condition, once.

`deck_cards.foil` is added the same way. Older rows didn't record a finish, so a card is marked foil only if every owned copy of that printing is foil. `_merge_deck_rows()` then combines rows with the same printing, finish and section; totals stay the same.

---

## 3. Features

### Collection

- `/api/collection` groups rows by name: total `quantity`, `printings[]` (set, collector number, finish, storage, quantity, image), `sets[]`, and the decks that use the card. The display row prefers a foil printing with an image.
- Filters: text (name / type / rules text), colour identity (`C` = colourless), rarity, finish, deck, storage location, **⚡ SORTING Shared** (2+ decks) and **Unassigned** (no deck). Grouping and sorting happen before paging, so sorts are correct across pages.
- Card window: every printing with editable quantity, finish and storage; **＋ Add** adds a copy of that exact printing.
- Bulk actions: select names on one page or across all pages of a filter, then:
  - **Edit:** set or clear the storage location or finish of the selected printings (`POST /api/collection/bulk-edit`). Rows that become identical (same printing, finish and location) are merged.
  - **Add to deck:** one copy of each name, to the mainboard or sideboard, using the normal deck rules (names already in the deck are skipped).
  - **Remove:** review every printing and choose how many copies of each to remove (`POST /api/collection/bulk-delete`).
- Every removal asks for confirmation first, including saving a printing with quantity 0.

### Decks

- **＋ New Deck** creates an empty deck (Commander by default) and opens it in Edit Deck.
- **Viewing** a deck has no controls that change it. A Commander deck without a commander shows a prompt to set one.
- **✏️ Edit Deck** shows the deck beside a finder (a sheet from the bottom on narrow screens). There is one row per printing, finish and section, with rows of the same card under one heading. Each has − / +, 👑, 📦, ✕, ⇄ replace and, if you own a printing other than the one it uses, a printing button. The button opens a window with a picture of each owned printing (`printing-picker.js`), also used by the finder.
- Each entry in `printings[]` (deck rows, search and recommendations, all from `printings_of()`) is one printing and finish, with its storage `boxes` and the `decks` that use it. `decks` comes from the deck rows, never from the boxes. For a card that can't be added again, the finder's printing button changes the deck's row.
- **Copies per deck:** adding, raising a quantity, switching a printing and swapping are refused (`owned_copies`, `_check_owned()`) if the deck would have more of a printing and finish than you own. It is per deck, because decks share cards. Undo and deck imports don't check it. A row without a printing counts every copy of the card.
- **Which printing is offered first** (`printingRank()`): one with copies in another deck that this deck doesn't have yet, by the reuse order of those decks, then any with copies left. It matches what `_fill()` takes first.
- **Reuse order** (`reuse-order.js`, `decks_in_order()`): `decks.reuse_rank`, saved for every deck at once. Decks without a place go last, oldest first.
- **Several copies** (`_fill()`): with `fill` set to `shared`, an add or a swap takes the copies other decks have first, deck by deck in the reuse order, and then the rest in collection order. `chosen` uses up the given printing before that. It is one change, so one undo. Swapping to another printing of the same card doesn't fill.
- **Replacing** is one request: the new card takes the old one's section, or the swap is refused and nothing changes. For a land, the finder lists lands first.
- **Finder:** searches only your collection. It opens on **⭐ Recommended** if the deck has a commander, otherwise on **Search**. Cards already in the deck, and cards other decks use, are labelled.
- **Delete deck** is at the bottom of Edit Deck. Its confirmation starts on No, and it can't be undone.
- **Undo:** a card change saves at once and shows a pop-up for 15 seconds, on every page. Quick − / + on one row share a pop-up. Bulk **Add to deck** and deck imports have none.
- **Commander colour identity:** once a commander is set (partners are combined), the finder lists only cards whose colour identity fits (untick **Legal only** to see the rest), and the API rejects others. Cards that no longer fit after the commander changes stay in the deck and are flagged. Identity comes from Scryfall data cached on each card.
- **⭐ Recommended:** `GET /api/decks/<id>/recommendations` loads the commander's EDHREC page (`json.edhrec.com`; partner pairs supported) and keeps cards you own that fit the colour identity and aren't already in the deck. The default ranking is **inclusion %**: the share of that commander's EDHREC decks running the card (`num_decks / potential_decks`), as on EDHREC's *Top Cards* list. Other sorts: synergy, deck count, name. You can filter by EDHREC list (Top Cards, High Synergy Cards, Creatures…). Rows marked `⚡ in N decks` are already used elsewhere, so they would join the Pool.

How changes work (`deck_edit.py`): a **slot** is card name + printing + finish + section, with one row each. Every edit is a list of **deltas**, signed numbers of copies on slots, and its response returns them as `change`. `undo.js` keeps them in the tab's `sessionStorage`, and `POST /api/decks/<id>/undo` applies the opposite. So changes can be undone in any order, except when a later one used up the copies: then the later one has to be undone first. A card that has left the collection can't come back. On the Decks page, edits and undos run one at a time in click order.

- **⚡ Needs sharing** (`sharing.py`): printings (with finish) used by two or more decks that together need more copies than you own, sideboards included. Other printings of the card don't count, so shared basic lands are listed. A printing you don't own, from an imported list, counts as free copies of the same card. Copies go to the decks with a home first (`printing_homes`), then to a deck whose `Deck: <name>` storage box holds the printing, then to the deck that had it first. That choice is saved when the list is loaded, because deck rows get new ids when edited.
- **Finder search** (`card_search.py`): **Card text** needs every word or quoted phrase in the text of one owned copy, and shows the lines that matched. Colours use the colour identity. A commander is a legendary creature or vehicle, a legendary spacecraft that becomes a creature, a Background, or a card that says it can be one; only the front face counts. After a commander is added, the colour filter is cleared. A search lists at most 60 cards, commanders and favourites all of them.
- **♥ Favourites** (`favourites.js`): the page keeps one list of favourite names and draws every heart from it, so the other endpoints don't report it. The finder tab is `/api/collection/search` with `favourites=1`, without that search's limits.

### Import

- Text lists: `qty [x] name [(SET) [collector#]] [*F* | *E* | [foil]]`. A collector number is only read after a set code, so multi-word names without a set are kept whole. Set + collector number selects the exact printing.
- Collection CSVs (ManaBox, Moxfield, Delver Lens, Dragon Shield…): detected from the header row; columns are matched by name (`_CSV_COLUMNS` in `importer.py`). Scryfall ID or set + collector number selects the printing; foil, quantity, purchase price and binder/location are kept (condition columns and ManaBox wishlist rows are ignored), and a row's binder overrides the Storage field. If set + number points to a different card than the name, the named card is imported from that set.
- Collection imports are previewed before saving. **Missing only** adds `file copies - owned copies` per printing + finish, counted across all storage locations; it never lowers a quantity.
- Any row saved as a different printing than requested is reported. If Scryfall can't be reached the import stops and saves nothing (`ScryfallUnavailable`).
- Deck text: `Commander` / `Deck` / `Sideboard` / `Maybeboard` headers and Archidekt category tags set the section; maybeboard cards and cards whose primary category is `{noDeck}` are skipped.
- Archidekt URLs are read through Archidekt's public deck API; categories the owner excluded from the deck are skipped. A deck that can't be fetched returns an error.
- If no card in a decklist can be found, no deck is created and the cards are listed. If some are found, the deck is created and the rest are listed.
- After a successful import, the form is cleared for the next one, except fields changed in the meantime.
- Cards are resolved with Scryfall's bulk `/cards/collection` endpoint (75 per request, duplicates sent once, paced to 2 requests per second, 429 retry; an unknown set + collector number is retried by name + set), with single-card lookups as a fallback.

### Pricing

- Stored per printing from Scryfall: TCGplayer market price (USD, non-foil and foil/etched) and MTGO price in tix.
- Every copy is valued as **Lightly Played**: the stored near-mint prices are multiplied by `LP_PRICE_FACTOR` (default 0.85, set in the environment) for card prices, price sorting and totals. MTGO tix are not adjusted.
- The card window also shows Cardmarket (EUR) and links to TCGplayer, Card Kingdom and Cardmarket from the live Scryfall card.
- CAD = USD × a live exchange rate (open.er-api.com, falling back to frankfurter.app), cached for an hour. Navbar totals use the TCGplayer price for each copy's finish. **↻** re-fetches all prices.

### SORTING Builder

- **Load from Local Collection** opens a selection list of database decks; already-loaded decks are skipped.
- Slot *N* is palette colour *N* (48 colours). A new deck takes the first free slot, so removing a deck frees its colour; decks are listed in slot order. Beyond 48 decks, colours are reused as half-marks.
- Results: every card with its decks and stripe preview, Pool-only and not-yet-marked filters, overlap matrix, SCRY-Mode (one card at a time), CSV, print and JSON backup.
- A loaded deck is a copy. Later deck edits appear only after the deck is removed and loaded again.
- State is stored in the browser's `localStorage`, not the database. Use JSON export to move it between browsers.

---

## 4. Design decisions

| Decision | Reason |
| --- | --- |
| Separate `Card` and `DeckCard` | Physical copies exist independently of decks; many decks can list the same card without duplicating inventory. |
| Match decks to the collection by name | Any printing is interchangeable in a deck, which is what makes a shared Pool work. |
| Save each deck edit, with a short undo | No draft to save or lose; a swap or removal takes one step and no confirmation. |
| Undo by applying the opposite | Later changes are kept, and the server doesn't need a history. |
| Colour identity from Scryfall | Enforces Commander deck-building rules from locally cached data. |
| EDHREC for recommendations, cached | Popularity data only EDHREC has; caching keeps the builder fast and usable offline with the last fetched data. |
| SQLite, Flask, vanilla JS | Single-user, self-hosted, no build step; easy to run on a NAS in Docker. |

---

## 5. Tech stack

Python 3.12, Flask 3.1, Flask-SQLAlchemy 3.1 (SQLAlchemy 2), SQLite, Jinja2 templates with vanilla JS/CSS, Docker image built by GitHub Actions and published to GHCR. The container runs Gunicorn (one worker so there is a single SQLite writer, four threads); `python run.py` starts Flask's development server for local use. Both listen on port `7432`. Setup instructions are in the [README](README.md).
