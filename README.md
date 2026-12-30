# MTG Collection & SORTING Deck Hub

A self-hosted Magic: The Gathering collection manager and deck builder for the **"one card, every deck"** approach: you own one copy of a staple, it lives in a shared Pool, and every deck that runs it borrows it. The app tracks what you own, which decks use each card, and how to mark sleeves so shared cards can be sorted back into their decks.

Background, data model and design decisions: [PROJECT_OVERVIEW.md](PROJECT_OVERVIEW.md).

---

## Features

| Page | What it does |
| --- | --- |
| **Collection** (`/collection`) | Table or grid view of everything you own. Copies with the same name are grouped into one row (total quantity, every printing listed). Search by name, type or rules text; filter by colour identity, rarity, finish, deck, storage location, or **⚡ SORTING Shared** (cards in 2+ decks). Sort by name, price, quantity, mana value, rarity or date added. The card window shows every printing (edit quantity / finish / storage, **＋ Add** a copy of that printing) and prices. Select cards across pages, then **✏️ Edit** them (move to a storage box, change finish), **🗂️ add them to a deck**, or **remove** them, choosing how many copies of each printing to remove. |
| **Decks** (`/decks`) | Opening a deck shows it without anything that can change it. **✏️ Edit Deck** puts the deck next to a card finder: add cards **from your collection only**, replace one with **⇄**, pick another printing you own from its picture, and change quantity or section. Changes save as you go, and each can be undone for 15 seconds, also from another page. Commander decks only take cards inside the commander's colour identity, and one of each except basic lands and cards that allow more. Size badges check 100 (Commander), 40 (Draft/Sealed) or 60 (others), excluding the sideboard. The finder's **Search** tab looks in names and types or in the card text (every word, or a "quoted phrase"), and filters by colour identity. With **Add to: 👑 Commander** it lists only cards that can be a commander. The finder's **⭐ Recommended** tab lists cards you own that EDHREC suggests for your commander, ranked by how many of that commander's decks run them. The finder's **♥ Favourites** tab lists the cards you marked with a heart, on any page, that fit the deck's colours. **⚡ Needs sharing** lists the printings your decks use more often than you own them, basic lands included, which deck has the real card, and which need a stand-in. |
| **Import** (`/import`) | Paste a card list or load a collection CSV (ManaBox, Moxfield, Delver Lens…) into the collection, or import a deck from an Archidekt URL or exported text (optionally adding its cards to the collection). |
| **SORTING Builder** (`/sorting`) | Load decks from the database, see which cards are in 2+ decks (the Pool), and get the sleeve-stripe colours for every card: up to 48 deck slots (96 with half-marks), overlap matrix, step-by-step SCRY-Mode, CSV / print / JSON export. |

Rules the app enforces:

- **Collection = physical copies; decks = lists.** A deck slot doesn't reserve a copy, so one owned card can sit in many decks. Removing a card from a deck never touches the collection. Removing the **last** copy from the collection also removes it from every deck.
- **Names, not printings, connect the two.** Any printing you own satisfies a deck slot.

External data (all optional; cached so the app keeps working offline):

| Source | Used for |
| --- | --- |
| [Scryfall](https://scryfall.com/docs/api) | Card data, images, prices (TCGplayer USD, Cardmarket EUR, MTGO tix). Paper prices are shown as Lightly Played: 85% of near mint, or set `LP_PRICE_FACTOR` |
| [EDHREC](https://edhrec.com) | Commander recommendations (cached 7 days per commander) |
| [Archidekt](https://archidekt.com) | Deck import by URL (public decks) |
| open.er-api.com / frankfurter.app | USD → CAD exchange rate (cached 1 hour) |

---

## Quick start

<details>
<summary><strong>Run locally with Python</strong></summary>

Requires Python 3.12+.

1. `pip install -r requirements.txt`
2. `python run.py`
3. Open `http://localhost:7432`

The database is created at `data/collection.db` on first run; back it up. `python run.py` uses Flask's built-in server, which is fine for local use; the Docker image runs Gunicorn instead.

</details>

<details>
<summary><strong>TrueNAS SCALE with Dockge (recommended for NAS)</strong></summary>

1. Create a dataset for the database, e.g. `/mnt/SSDs/Databases/MTG-collection`.
2. **Apps → Dockge → Stacks → Add Stack** and paste this repo's `docker-compose.yml`.
3. Set `MTG_DATA_PATH` to the dataset path and `SECRET_KEY` to a long random string.
4. **Deploy**. It pulls `ghcr.io/weareworking/mtg-collection:latest`; to update after a push to `main`, click **Redeploy**.

Full steps: [docs/install-dockge.md](docs/install-dockge.md)

</details>

<details>
<summary><strong>TrueNAS SCALE Custom App (without Dockge)</strong></summary>

1. Create the same dataset as above.
2. **Apps → Custom App → Create**, paste `docker-compose.yml`.
3. Set `MTG_DATA_PATH` (host path) and `SECRET_KEY`.
4. Update later with the app's **Update** button.

Full steps: [docs/install-truenas-custom-app.md](docs/install-truenas-custom-app.md)

</details>

<details>
<summary><strong>Docker on any machine</strong></summary>

```bash
cp .env.example .env   # set MTG_DATA_PATH and SECRET_KEY
docker compose pull
docker compose up -d
```

The app listens on port `7432`. If that port is taken, change the host side of the mapping, e.g. `"7433:7432"`. The container serves the app with Gunicorn (1 worker, 4 threads).

</details>

---

## Typical workflow

1. **Import** your collection and existing decks, or create decks on **Decks → ＋ New Deck**.
2. In **✏️ Edit Deck**, set the **👑 Commander**, then add cards from **Search** or **⭐ Recommended**.
3. **Collection → ⚡ SORTING Shared** shows your Pool; set a storage location for those cards.
4. **SORTING Builder → Load from Local Collection**, pick decks, then mark sleeves from the table or SCRY-Mode.

---

## Import formats

One card per line: quantity, name, then optionally `(SET)`, collector number and finish.

```
4 Lightning Bolt
3x Llanowar Elves
2 Snapcaster Mage (ISD)
1x Swords to Plowshares (CMM) 50 *F*
1 Black Lotus (LEA) [foil]
```

With a set code and collector number (`(CMM) 50`) that exact printing is imported.

**Collection CSV exports** from scanner and collection apps (ManaBox, Moxfield, Delver Lens, Dragon Shield…) can be pasted or loaded with **📄 Load CSV / text file…** on the Collection Import tab. The header row is detected automatically; `Scryfall ID` or set + collector number columns pick the exact printing, and foil, quantity, purchase price and binder/location columns are kept (condition and ManaBox wishlists are ignored). For example, a ManaBox export:

```
Name,Set code,Set name,Collector number,Foil,Rarity,Quantity,ManaBox ID,Scryfall ID,Purchase price,Misprint,Altered,Condition,Language,Purchase price currency
Sol Ring,C21,Commander 2021,263,foil,uncommon,1,…,…,1.00,false,false,near_mint,en,USD
```

Collection imports show a **preview** first. If you already own some of the cards, choose **Add only the missing** (the file is your whole collection) or **Add all** (these are new cards). Imports can't be undone, so back up `collection.db` before a large one.

Deck text may contain `Commander`, `Deck`/`Mainboard`, `Sideboard` and `Maybeboard` headers; a blank line ends the Commander block. A `Companion` goes to the sideboard. Archidekt category tags (`[Commander{top}]`, `[Sideboard]`) put a card in that section. **Maybeboard cards, and cards whose primary Archidekt category is excluded from the deck (`{noDeck}`), are skipped.** Imported decks are stored under `Deck: <name>` in the collection unless you enter a storage location. If none of the cards can be found, no deck is created.

---

<details>
<summary><strong>Project structure and API</strong></summary>

```
app/
  __init__.py   app factory, SQLite setup, column migrations
  models.py     Card, Deck, DeckCard, PrintingHome, CardHome, Favourite, EdhrecCache
  routes.py     pages + JSON API
  deck_edit.py  deck rules, deck view, deck changes and undo
  card_search.py  card text search, and which cards can be a commander
  sharing.py    cards several decks share, and which deck has the real one
  importer.py   text / Archidekt parsing and import
  scryfall.py   Scryfall client (bulk lookups, retries)
  pricing.py    price selection and USD→CAD rate
  edhrec.py     EDHREC commander data + cache
  templates/    Jinja pages
  static/       app.js (collection, import, shared code), favourites.js, decks.js, printing-picker.js, reuse-order.js, sharing.js, undo.js, sorting.js, CSS, mana symbols
data/           collection.db (created on first run)
docs/           TrueNAS install guides
```

| Method | Endpoint | Purpose |
| --- | --- | --- |
| `GET` | `/api/collection` | Grouped collection search. Params: `q`, `color` (WUBRG or `C`), `rarity`, `foil`, `set_code`, `storage`, `in_deck` (`shared`, `unassigned`, `favourites`, `deck:<id>`, `storage:<name>`), `sort` (`name`, `price`, `quantity`, `cmc`, `rarity`, `added_at`), `order`, `page`, `per_page` |
| `GET` `PUT` `DELETE` | `/api/collection/<id>` | Read, edit or delete one printing row |
| `POST` | `/api/collection/bulk-delete` | `{items: [{printing_id, quantity?}]}` or `{ids: [...]}` |
| `POST` | `/api/collection/bulk-edit` | `{ids: [...], storage_location?, foil?}`; identical rows are merged |
| `GET` | `/api/collection/search` | Owned cards for the deck builder (`q`, `deck_id`, `all=1` to ignore colour identity, `lands_first=1`, `favourites=1`, `text=1` to search the card text, `colors=G,U` or `C`, `exact=1`, `commander=1`) |
| `GET` | `/api/collection/storage-locations` | Distinct storage locations |
| `POST` | `/api/collection/refresh-prices` | Re-fetch all prices from Scryfall |
| `GET` `POST` | `/api/decks` | List decks / create an empty deck |
| `GET` `PUT` | `/api/decks/order` | The reuse order of the decks / save it: `{ids}` with every deck once |
| `GET` `PUT` `DELETE` | `/api/decks/<id>` | Deck with its cards, their owned printings and other decks / rename or change format / delete |
| `POST` | `/api/decks/<id>/cards` | Add an owned card (`name`, or `collection_card_id` for that printing; `quantity`, `is_commander`, `is_sideboard`, `fill` to use several printings) |
| `PUT` `DELETE` | `/api/decks/<id>/cards/<card_id>` | Change quantity, section or printing (`quantity`, `is_commander`, `is_sideboard`, `collection_card_id`, `count`) / remove from deck |
| `POST` | `/api/decks/<id>/cards/<card_id>/swap` | Replace `count` copies (default 1) with another owned card: `{collection_card_id, count?, fill?}` |
| `POST` | `/api/decks/<id>/undo` | Undo a change: `{deltas}`, from the `change` that every card edit above returns |
| `GET` | `/api/decks/<id>/recommendations` | EDHREC suggestions you own (`sort=top\|synergy\|decks\|name`, `category`, `refresh=1`, `lands_first=1`) |
| `POST` | `/api/import/collection` | `{text, storage?, mode?, preview?}`; `mode` is `add` or `missing` (only copies not owned yet) |
| `POST` | `/api/import/deck` | Deck import from text or an Archidekt URL; 400 if no card was found |
| `GET` | `/api/favourites` | Names of the favourite cards |
| `POST` | `/api/favourites` | Mark or unmark an owned card: `{name, favourite}` |
| `GET` | `/api/sharing` | Printings that more decks use than you own copies of, with the real copies per deck |
| `POST` | `/api/sharing/home` | Move a real copy to another deck: `{name, scryfall_id, foil, deck_id}` |
| `GET` | `/api/sorting/sync-data`, `/api/sorting/shared` | Decks for the SORTING builder; cards in 2+ decks |
| `GET` | `/api/stats`, `/api/currency` | Navbar totals; USD→CAD rate |
| `GET` | `/api/scryfall/card/<scryfall_id>` | Full Scryfall card (cached) |

Card edits answer a refusal with `{error, code}` and change nothing. `PUT`, `DELETE` and swap also take `expect`, the row as you last read it: `{name, scryfall_id, foil, is_commander, is_sideboard, quantity}`, all required. If the row is different now, the edit is refused with 409 (`stale`).

</details>

---

## Sleeve-marking markers

SORTING assigns each deck a slot (1–48) and a stripe colour. Use one paint marker per slot and keep them in slot order. Fine-tip acrylic markers work well, for example the [Betem 48-colour dual-tip acrylic set](https://www.amazon.ca/dp/B0BR3XX6NC). The on-screen colours are a guide; your markers won't match them exactly.

Mark the **inner** (perfect-fit) sleeve, never the outer one, so a shared card can move between decks in the same outer sleeve. Avoid metallic markers; they rub off.
