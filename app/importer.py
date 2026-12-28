"""
Importers for plain-text card lists, Archidekt text exports and Archidekt URLs.

Plain-text lines (quantity, name, optional set code, optional foil marker):
    4 Lightning Bolt
    3x Llanowar Elves
    2 Snapcaster Mage (ISD)
    1 Black Lotus (LEA) [foil]

Archidekt text exports add a collector number, finish and category tags:
    4x Lightning Bolt (M11) 7
    2x Snapcaster Mage (ISD) 78 *F*
    1x Tamiyo, Collector of Tales (plst) WAR-220
    1x Atraxa, Praetors' Voice (2x2) 190 [Commander{top}]

A collector number is only recognised after a set code, so multi-word names
without a set code ("4 Lightning Bolt") are kept whole. With a set code and
collector number the exact printing is imported (e.g. a borderless variant).

Collection CSV exports from scanner and collection apps (ManaBox, Moxfield,
Delver Lens, Dragon Shield…) are detected by their header row; columns are
matched by name (see ``_CSV_COLUMNS``). A ``Scryfall ID`` column pins the
exact printing. ManaBox wishlist rows (``Binder Type`` = list) are skipped.

Archidekt URLs (public decks) are fetched through Archidekt's JSON API:
    https://archidekt.com/decks/7760144/zimone_mystery_unraveler
"""
import csv
import hashlib
import io
import math
import re
import time
import unicodedata

import requests
from . import db
from .deck_edit import merge_duplicate_rows
from .models import Card, Deck, DeckCard
from . import scryfall


# ── Parsing ──────────────────────────────────────────────────────────────────

_LINE_RE = re.compile(
    r'^(\d+)x?\s+'                          # quantity, optional "x"
    r'(.+?)'                                 # card name
    r'(?:\s+\(([A-Za-z0-9]+)\)'              # optional set code, e.g. (MH2)
    r'(?:\s+(\S+))?)?'                       # optional collector number after the set
    r'\s*$',
    re.IGNORECASE,
)

# Finish markers: Archidekt *F* (foil) / *E* (etched), or a plain [foil]
_FOIL_RE = re.compile(r'\*F\*|\*E\*|\[foil\]', re.IGNORECASE)
# Archidekt category tags "[Ramp,Commander{top}]" and label tags "^Have,#37d67a^"
_CATEGORY_RE = re.compile(r'\[([^\]]*)\]')
_LABEL_RE = re.compile(r'\^[^^]*\^')
_SECTION_RE = re.compile(
    r'^(?:/+\s*)?(sideboard|commander|companion|maybeboard|mainboard|deck)\s*:?\s*$',
    re.IGNORECASE,
)
_ARCHIDEKT_URL_RE = re.compile(r'archidekt\.com/decks/(\d+)', re.IGNORECASE)


def _section_from_categories(categories: list[str], excluded: set[str] = frozenset()) -> str | None:
    """Map Archidekt category tags to a deck section (None = not specified).

    ``'maybeboard'`` means "not part of the deck": the Maybeboard itself, or a
    card whose first (primary) category is excluded from the deck. Text
    exports mark those with ``{noDeck}``; the API lists them in ``excluded``.
    """
    categories = [c for c in (categories or []) if isinstance(c, str) and c.strip()]
    names = {c.split('{')[0].strip().lower() for c in categories}
    if 'maybeboard' in names:
        return 'maybeboard'
    if categories:
        first = categories[0]
        if '{nodeck}' in first.lower() or first.split('{')[0].strip().lower() in excluded:
            return 'maybeboard'
    if 'commander' in names:
        return 'commander'
    if 'sideboard' in names or 'companion' in names:
        return 'sideboard'
    return None


def parse_line(line: str) -> dict | None:
    """Parse one card line.

    Returns ``{quantity, name, set_code, foil, section}`` or None for blank
    lines, comments and unparseable text. ``section`` comes from Archidekt
    category tags and is None when the line has none.
    """
    line = line.strip()
    if not line or line.startswith('//') or line.startswith('#'):
        return None

    foil = bool(_FOIL_RE.search(line))
    line_clean = _FOIL_RE.sub('', line)
    categories = []
    for tag in _CATEGORY_RE.findall(line_clean):
        categories.extend(t for t in tag.split(',') if t.strip())
    line_clean = _CATEGORY_RE.sub('', line_clean)
    line_clean = _LABEL_RE.sub('', line_clean).strip()

    m = _LINE_RE.match(line_clean)
    if not m:
        return None

    set_code = (m.group(3) or '').upper() or None
    return {
        'quantity': int(m.group(1)),
        'name': m.group(2).strip(),
        'set_code': set_code,
        'collector_number': (m.group(4) or None) if set_code else None,
        'foil': foil,
        'section': _section_from_categories(categories),
    }


def parse_collection_text(text: str) -> list[dict]:
    """Parse a collection list into card dicts (section tags are ignored)."""
    results = []
    for line in text.splitlines():
        parsed = parse_line(line)
        if parsed:
            parsed.pop('section', None)
            results.append(parsed)
    return results


# ── Collection CSV ───────────────────────────────────────────────────────────

# Field → accepted header names (lowercase, "_" and "-" read as spaces).
# Order matters: the first header found wins, so "set code" beats "set".
_CSV_COLUMNS = {
    'name': ('name', 'card name', 'card'),
    'quantity': ('quantity', 'count', 'qty', 'amount', 'total qty'),
    'set_code': ('set code', 'setcode', 'edition code', 'edition', 'set'),
    'collector_number': ('collector number', 'collector no', 'collector #', 'card number', 'number', 'cn'),
    'scryfall_id': ('scryfall id', 'scryfallid'),
    'foil': ('foil', 'finish', 'printing', 'is foil'),
    'purchase_price': ('purchase price', 'price bought', 'acquired price'),
    'binder_type': ('binder type',),
    'storage': ('binder name', 'binder', 'folder name', 'folder', 'location', 'storage location', 'storage'),
}

MAX_QUANTITY = 100_000   # per row; anything larger is a broken file


def _norm_header(value: str) -> str:
    return re.sub(r'\s+', ' ', re.sub(r'[_\-]', ' ', (value or '').strip().lower().lstrip('﻿'))).strip()


def _csv_column_map(header: list[str]) -> dict:
    """Map our field names to column indexes for a CSV header row."""
    normalised = [_norm_header(h) for h in header]
    mapping = {}
    for field, aliases in _CSV_COLUMNS.items():
        for alias in aliases:
            if alias in normalised:
                mapping[field] = normalised.index(alias)
                break
    return mapping


def _csv_reader(text: str):
    """Reader using the delimiter that recognises the most header columns.

    ``csv.Sniffer`` is not used: it turns off doubled-quote handling when the
    header row has no quotes, which breaks names like ``"Ach! Hans, Run!"``.
    """
    first = next((line for line in text.splitlines() if line.strip()), '')

    def _matches(delimiter):
        header = next(csv.reader([first], delimiter=delimiter, skipinitialspace=True), [])
        return len(_csv_column_map(header))

    delimiter = max(',;\t', key=_matches)
    return csv.reader(io.StringIO(text, newline=''), delimiter=delimiter, skipinitialspace=True)


def looks_like_csv(text: str) -> bool:
    """True when the first non-empty line is a CSV header with a card name column."""
    first = next((line for line in (text or '').splitlines() if line.strip()), '')
    header = next(_csv_reader(first), [])
    mapping = _csv_column_map(header)
    return ('name' in mapping or 'scryfall_id' in mapping) and len(header) >= 2


def _csv_foil(value: str) -> bool:
    v = (value or '').strip().lower()
    return v in ('foil', 'etched', 'true', 'yes', 'y', '1', 'f', 'e') or 'foil' in v and 'non' not in v and 'normal' not in v


def parse_collection_csv(text: str) -> tuple[list[dict], list[str], int]:
    """Parse a collection CSV export into ``(entries, row errors, wishlist rows skipped)``.

    Entries have ``quantity, name, set_code, collector_number, scryfall_id,
    foil, purchase_price, storage``. Condition columns are ignored.
    """
    rows = _csv_reader((text or '').lstrip('﻿'))

    header = None
    entries, errors = [], []
    wishlist = 0
    for line_no, row in enumerate(rows, start=1):
        if not any(cell.strip() for cell in row):
            continue
        if header is None:
            header = _csv_column_map(row)
            continue

        def cell(field):
            idx = header.get(field)
            return row[idx].strip() if idx is not None and idx < len(row) else ''

        # ManaBox: "binder" and "deck" rows are owned cards, "list" is a wishlist
        if cell('binder_type').lower() == 'list':
            wishlist += 1
            continue

        name = cell('name')
        scryfall_id = cell('scryfall_id').lower() or None
        if name and not scryfall.is_scryfall_id(scryfall_id):
            scryfall_id = None
        if not name and not scryfall_id:
            errors.append(f'Row {line_no}: no card name')
            continue
        qty_raw = cell('quantity')
        try:
            quantity = int(float(qty_raw)) if qty_raw else 1
            if quantity > MAX_QUANTITY:
                raise ValueError
        except (ValueError, OverflowError):
            errors.append(f'Row {line_no}: invalid quantity "{qty_raw}" for {name or scryfall_id}')
            continue
        if quantity < 1:
            continue
        price_raw = cell('purchase_price').replace('$', '').replace(',', '.')
        try:
            purchase_price = float(price_raw) if price_raw else None
        except ValueError:
            purchase_price = None
        if purchase_price is not None and not math.isfinite(purchase_price):
            purchase_price = None
        set_code = cell('set_code').upper() or None
        if set_code and not re.fullmatch(r'[A-Z0-9]{2,6}', set_code):
            set_code = None   # a set *name* ("Modern Horizons 3"), not a code
        entries.append({
            'quantity': quantity,
            'name': name,
            'set_code': set_code,
            'collector_number': (cell('collector_number') or None) if set_code else None,
            'scryfall_id': scryfall_id,
            'foil': _csv_foil(cell('foil')),
            'purchase_price': purchase_price,
            'storage': cell('storage') or None,
        })
    return entries, errors, wishlist


def parse_deck_text(text: str) -> dict:
    """Parse a deck export into ``{'mainboard': [...], 'sideboard': [...], 'commander': [...]}``.

    Section headers (``Commander:``, ``Sideboard:``, ``Maybeboard:``…) switch
    the current section, and a blank line ends a Commander or Companion block.
    An Archidekt category tag on a line overrides the current section. A
    companion starts outside the deck, so it goes to the sideboard.
    Maybeboard cards are not part of the deck and are skipped.
    """
    sections = {'mainboard': [], 'sideboard': [], 'commander': []}
    current_section = 'mainboard'
    single_block = False   # inside a Commander / Companion block

    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            # A blank line closes a Commander / Companion block (MTGA / Moxfield layout)
            if single_block:
                current_section = 'mainboard'
                single_block = False
            continue

        m = _SECTION_RE.match(stripped)
        if m:
            keyword = m.group(1).lower()
            single_block = keyword in ('commander', 'companion')
            if keyword in ('sideboard', 'companion'):
                current_section = 'sideboard'
            elif keyword == 'commander':
                current_section = 'commander'
            elif keyword == 'maybeboard':
                current_section = 'maybeboard'
            else:
                current_section = 'mainboard'
            continue

        parsed = parse_line(stripped)
        if not parsed:
            continue
        section = parsed.pop('section') or current_section
        if section in sections:
            sections[section].append(parsed)

    return sections


def fetch_archidekt_deck(url_or_id: str) -> dict | None:
    """Fetch a public Archidekt deck by URL or numeric ID.

    Returns ``{name, format, description, sections}`` with the same section
    layout as :func:`parse_deck_text`, or None if the deck can't be fetched.
    Maybeboard cards and cards whose primary category is excluded from the
    deck are skipped.
    """
    deck_id = None
    m = _ARCHIDEKT_URL_RE.search(url_or_id)
    if m:
        deck_id = m.group(1)
    elif url_or_id.strip().isdigit():
        deck_id = url_or_id.strip()

    if not deck_id:
        return None

    api_url = f'https://archidekt.com/api/decks/{deck_id}/'
    try:
        resp = requests.get(api_url, headers={'User-Agent': 'MTGCollectionManager/1.0'}, timeout=15)
        if resp.status_code != 200:
            return None
        data = resp.json()
    except (requests.RequestException, ValueError):
        return None
    if not isinstance(data, dict):
        return None

    sections = {'mainboard': [], 'sideboard': [], 'commander': []}

    # Categories the deck owner excluded from the deck (e.g. "Considering")
    excluded = {
        (cat.get('name') or '').strip().lower()
        for cat in (data.get('categories') or [])
        if isinstance(cat, dict) and cat.get('includedInDeck') is False
    }

    for c in data.get('cards') or []:
        card_obj = c.get('card') or {}
        oracle = card_obj.get('oracleCard') or {}
        name = oracle.get('name') or card_obj.get('displayName') or ''
        if not name:
            continue
        edition = ((card_obj.get('edition') or {}).get('editioncode') or '').upper()
        categories = c.get('categories') or []

        section = _section_from_categories(categories, excluded)
        if section == 'maybeboard':
            continue
        modifier = c.get('modifier') or ''
        foil = modifier in ('Foil', 'Etched')

        entry = {
            'scryfall_id': card_obj.get('uid'),
            'name': name,
            'set_code': edition or None,
            'quantity': c.get('quantity', 1),
            'foil': foil,
        }

        sections[section or 'mainboard'].append(entry)

    return {
        'name': data.get('name', 'Archidekt Deck'),
        'format': data.get('deckFormat', ''),
        'description': data.get('description', ''),
        'sections': sections,
    }


# ── Card lookup resolver ──────────────────────────────────────────────────────

def _name_key(name: str) -> str:
    """Front-face name without case or accents, for "is this the same card?" checks."""
    front = (name or '').split(' // ')[0].strip().lower().replace('’', "'")
    return unicodedata.normalize('NFKD', front).encode('ascii', 'ignore').decode('ascii')


def _resolve_card(entry: dict, card_map: dict) -> dict | None:
    """Find a card in the bulk-lookup map, falling back to single Scryfall lookups.

    Every way of finding the exact printing (Scryfall ID, then set + collector
    number) is tried before settling for another printing by name. Callers
    report those with :func:`_substitution`.
    """
    sid = entry.get('scryfall_id')
    if sid and sid in card_map:
        return card_map[sid]

    name_clean = (entry.get('name') or '').strip()
    name_lower = name_clean.lower()
    set_code = entry.get('set_code')
    collector_number = entry.get('collector_number')

    def _same_card(card):
        """The printing found by set + number is the named card (guards against typos)."""
        return not name_clean or _name_key(card.get('name')) == _name_key(name_clean)

    # Exact printing
    if set_code and collector_number:
        card = card_map.get(scryfall.printing_key(set_code, collector_number))
        if card and _same_card(card):
            return card
    if sid:
        raw = scryfall.get_card_by_id(sid)
        if raw:
            return scryfall.flatten_card(raw)
    if set_code and collector_number:
        raw = scryfall.get_card_by_set_number(set_code, collector_number)
        if raw:
            flat = scryfall.flatten_card(raw)
            if _same_card(flat):
                return flat

    if not name_clean:
        return None  # CSV row with only a Scryfall ID that Scryfall doesn't know

    # Any printing with that name, preferring the requested set
    front = name_lower.split(' // ')[0].strip()
    for key in ((name_lower, set_code), (front, set_code), (name_lower, None), (front, None)):
        if key in card_map:
            return card_map[key]

    raw = scryfall.get_card_named(name_clean, set_code)
    if not raw and set_code:
        raw = scryfall.get_card_named(name_clean)
    return scryfall.flatten_card(raw) if raw else None


def _entry_label(entry: dict) -> str:
    label = entry.get('name') or entry.get('scryfall_id') or '?'
    if entry.get('set_code'):
        number = f" #{entry['collector_number']}" if entry.get('collector_number') else ''
        label += f" ({entry['set_code']}{number})"
    return label


def _substitution(entry: dict, card: dict) -> str | None:
    """Describe the difference when ``card`` is not what ``entry`` asked for, else None."""
    set_code, number = entry.get('set_code'), entry.get('collector_number')
    same_name = not entry.get('name') or _name_key(entry['name']) == _name_key(card['name'])
    if entry.get('scryfall_id') and entry['scryfall_id'] == card['scryfall_id']:
        return None
    if set_code and number:
        exact = scryfall.printing_key(set_code, number) == scryfall.printing_key(card['set_code'], card['collector_number'])
    elif set_code:
        exact = set_code == card['set_code']
    else:
        exact = not entry.get('scryfall_id')
    if exact and same_name:
        return None
    return f"{_entry_label(entry)} → {card['name']} ({card['set_code']} #{card['collector_number']})"


# ── Collection import ─────────────────────────────────────────────────────────

# Lookups of the last list, so confirming a preview doesn't query Scryfall again
_RESOLVED_TTL = 1800
_resolved_cache = {}


def _resolve_collection(text: str) -> dict:
    """Parse a list or CSV and look up every row. Nothing is saved."""
    digest = hashlib.sha256(text.encode('utf-8', 'replace')).hexdigest()
    cached = _resolved_cache.get(digest)
    if cached and time.monotonic() - cached['at'] < _RESOLVED_TTL:
        return cached

    errors, wishlist = [], 0
    is_csv = looks_like_csv(text.lstrip('﻿'))
    if is_csv:
        entries, errors, wishlist = parse_collection_csv(text)
    else:
        entries = []
        for entry in parse_collection_text(text):
            if 1 <= entry['quantity'] <= MAX_QUANTITY:
                entries.append(entry)
            else:
                errors.append(f"Invalid quantity {entry['quantity']} for {_entry_label(entry)}")

    card_map = scryfall.lookup_cards_bulk(entries)
    cards, substitutions = [], []
    for entry in entries:
        card = _resolve_card(entry, card_map)
        if card is None:
            errors.append(f"Not found: {entry['quantity']}x {_entry_label(entry)}")
            continue
        note = _substitution(entry, card)
        if note:
            substitutions.append(note)
        cards.append((entry, card))

    result = {
        'at': time.monotonic(),
        'format': 'csv' if is_csv else 'text',
        'rows': len(entries),
        'cards': cards,
        'errors': errors,
        'substitutions': list(dict.fromkeys(substitutions)),
        'wishlist': wishlist,
    }
    _resolved_cache.clear()
    _resolved_cache[digest] = result
    return result


def import_collection(
    text: str,
    default_storage: str = '',
    mode: str = 'add',
    preview: bool = False,
) -> dict:
    """Import a card list or collection CSV into the collection.

    CSV exports are detected by their header row (:func:`looks_like_csv`);
    their purchase price and binder/location columns are kept (condition is
    ignored). A row's own binder/location wins over ``default_storage``.

    ``mode``:

    - ``add``: add every copy in the list.
    - ``missing``: add only copies you don't own yet, for re-importing a full
      export. Copies are counted per printing + finish across all storage
      locations, so cards moved to another box still count. Quantities are
      never lowered.

    ``preview`` returns the same counts without saving anything. Copies are
    merged into an existing row when printing, finish and storage match.
    Raises ``ScryfallUnavailable`` (nothing saved) if Scryfall is down.
    """
    default_storage = (default_storage or '').strip() or None
    resolved = _resolve_collection(text)

    # Copies wanted per printing + finish + storage; rows for the same stack add up
    wanted = {}
    file_total = {}
    for entry, card in resolved['cards']:
        printing = (card['scryfall_id'], bool(entry.get('foil')))
        key = (*printing, entry.get('storage') or default_storage)
        stack = wanted.setdefault(key, {'quantity': 0, 'price': None, 'card': card})
        stack['quantity'] += entry['quantity']
        if stack['price'] is None:
            stack['price'] = entry.get('purchase_price')
        file_total[printing] = file_total.get(printing, 0) + entry['quantity']

    existing = {}
    owned_total = {}
    at_location = {}
    for row in Card.query.filter(Card.scryfall_id.isnot(None)).order_by(Card.id).all():
        printing = (row.scryfall_id, bool(row.foil))
        key = (*printing, row.storage_location or None)
        existing.setdefault(key, row)
        owned_total[printing] = owned_total.get(printing, 0) + (row.quantity or 0)
        at_location[key] = at_location.get(key, 0) + (row.quantity or 0)

    total = sum(file_total.values())
    already_owned = sum(min(qty, owned_total.get(p, 0)) for p, qty in file_total.items())

    result = {
        'preview': preview,
        'mode': mode,
        'format': resolved['format'],
        'rows': resolved['rows'],
        'total': total,
        'already_owned': already_owned,
        'missing': total - already_owned,
        'imported': 0,
        'skipped': len(resolved['errors']),
        'wishlist_skipped': resolved['wishlist'],
        'substitutions': resolved['substitutions'],
        'errors': list(resolved['errors']),
    }
    if not wanted and not result['errors'] and not result['wishlist_skipped']:
        result['errors'] = ['No valid card lines found.']
    if preview:
        return result

    still_missing = {p: max(0, qty - owned_total.get(p, 0)) for p, qty in file_total.items()}
    for key, stack in wanted.items():
        quantity = stack['quantity']
        if mode == 'missing':
            # Fill the locations that are short of what the file lists there
            short = max(0, quantity - at_location.get(key, 0))
            quantity = min(short, still_missing[key[:2]])
            still_missing[key[:2]] -= quantity
        if not quantity:
            continue

        row = existing.get(key)
        if row is not None:
            row.quantity = (row.quantity or 0) + quantity
            if row.purchase_price is None:
                row.purchase_price = stack['price']
        else:
            db.session.add(Card(
                quantity=quantity,
                foil=key[1],
                storage_location=key[2],
                purchase_price=stack['price'],
                **stack['card'],
            ))
        result['imported'] += quantity

    db.session.commit()
    return result


# ── Deck import ───────────────────────────────────────────────────────────────

def import_deck(
    text: str,
    deck_name: str,
    deck_format: str = 'Commander',
    description: str = '',
    add_to_collection: bool = True,
    collection_storage: str = '',
) -> dict:
    """Create a Deck (with DeckCards) from an Archidekt URL or deck text.

    With ``add_to_collection`` the cards are also added to the collection,
    stored under ``collection_storage`` (default ``"Deck: <name>"``).
    """
    stripped_text = text.strip()
    archidekt_data = None

    if 'archidekt.com/decks/' in stripped_text:
        archidekt_data = fetch_archidekt_deck(stripped_text)
        if archidekt_data is None:
            return {
                'deck_id': None, 'imported': 0, 'skipped': 0,
                'errors': ['Could not load the Archidekt deck. Check the URL, that the deck is public, '
                           'and that archidekt.com is reachable.'],
            }

    if archidekt_data:
        sections = archidekt_data['sections']
        deck_name = deck_name or archidekt_data['name']
        deck_format = deck_format or archidekt_data['format']
        description = description or archidekt_data['description']
    else:
        sections = parse_deck_text(text)

    # Archidekt reports formats as numeric IDs; treat those (and blanks) as Commander.
    _fmt = (deck_format or '').strip() if isinstance(deck_format, str) else str(deck_format).strip()
    if not _fmt or _fmt.isdigit():
        deck_format = 'Commander'

    all_entries = sections['mainboard'] + sections['sideboard'] + sections['commander']

    if not all_entries:
        return {'deck_id': None, 'imported': 0, 'skipped': 0, 'errors': ['No cards found in decklist.']}

    # Look everything up before writing, so an outage leaves no half-made deck
    card_map = scryfall.lookup_cards_bulk(all_entries)
    found = {id(entry): _resolve_card(entry, card_map) for entry in all_entries}

    def _not_found(entry):
        return f"Not found: {entry['quantity']}x {_entry_label(entry)}"

    if not any(found.values()):
        # An empty deck would be no use, and importing the corrected list would make a second one
        return {'deck_id': None, 'imported': 0, 'skipped': len(all_entries),
                'errors': [_not_found(entry) for entry in all_entries]}

    deck = Deck(name=deck_name, format=deck_format, description=description)
    db.session.add(deck)
    db.session.flush()

    imported = 0
    skipped = 0
    errors = []
    substitutions = []
    storage = collection_storage or f"Deck: {deck_name}"

    def _process_section(entries, is_sideboard=False, is_commander=False):
        nonlocal imported, skipped
        for entry in entries:
            card_data = found[id(entry)]
            if card_data is None:
                skipped += 1
                errors.append(_not_found(entry))
                continue
            note = _substitution(entry, card_data)
            if note:
                substitutions.append(note)

            deck_card = DeckCard(
                deck_id=deck.id,
                scryfall_id=card_data.get('scryfall_id'),
                name=card_data['name'],
                set_code=card_data.get('set_code'),
                quantity=entry['quantity'],
                is_commander=is_commander,
                is_sideboard=is_sideboard,
                image_uri=card_data.get('image_uri'),
                type_line=card_data.get('type_line'),
                mana_cost=card_data.get('mana_cost'),
                colors=card_data.get('colors'),
                color_identity=card_data.get('color_identity'),
                foil=bool(entry.get('foil')),
            )
            db.session.add(deck_card)

            if add_to_collection:
                foil = entry.get('foil', False)
                scryfall_id = card_data.get('scryfall_id')

                existing = None
                if scryfall_id:
                    existing = Card.query.filter_by(
                        scryfall_id=scryfall_id,
                        foil=foil,
                        storage_location=storage,
                    ).first()

                if existing:
                    existing.quantity += entry['quantity']
                else:
                    collection_card = Card(
                        quantity=entry['quantity'],
                        foil=foil,
                        storage_location=storage,
                        **card_data,
                    )
                    db.session.add(collection_card)

            imported += entry['quantity']

    _process_section(sections['commander'], is_commander=True)
    _process_section(sections['mainboard'])
    _process_section(sections['sideboard'], is_sideboard=True)
    merge_duplicate_rows(deck.id)   # a decklist can repeat a line

    db.session.commit()
    return {
        'deck_id': deck.id,
        'deck_name': deck_name,
        'imported': imported,
        'skipped': skipped,
        'substitutions': list(dict.fromkeys(substitutions)),
        'errors': errors,
    }
