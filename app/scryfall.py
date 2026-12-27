"""
Scryfall API client (https://scryfall.com/docs/api).

Bulk lookups use ``POST /cards/collection`` (up to 75 identifiers per
request). Requests are spaced to Scryfall's published limits: 2 per second for
the collection, search and named endpoints, 10 per second for the rest.

"Scryfall doesn't know this card" and "Scryfall can't be reached" are kept
apart: the first returns None, the second raises :class:`ScryfallUnavailable`,
so an outage is never mistaken for a missing printing.
"""
import re
import threading
import time
from datetime import datetime
from urllib.parse import quote

import requests

BASE_URL = 'https://api.scryfall.com'
HEADERS = {
    'User-Agent': 'MTGCollectionManager/1.0',
    'Accept': 'application/json',
    'Content-Type': 'application/json',
}
BATCH_SIZE = 75           # /cards/collection limit
MIN_INTERVAL = 0.1        # seconds between any two requests
STRICT_INTERVAL = 0.55    # seconds between requests to the endpoints below (limit: 2/s)
STRICT_PATHS = ('/cards/collection', '/cards/search', '/cards/named', '/cards/random')
MAX_ATTEMPTS = 4
COOLDOWN = 35             # seconds to stay quiet after HTTP 429 without a Retry-After

# Process-lifetime cache of full card objects fetched by ID (card modal)
_CACHE = {}

_UUID_RE = re.compile(r'[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}', re.IGNORECASE)

# Earliest time (monotonic) the next request may start, shared by all threads
_pace_lock = threading.Lock()
_next_any = 0.0
_next_strict = 0.0


class ScryfallUnavailable(Exception):
    """Scryfall could not be reached, or kept refusing requests."""


def is_scryfall_id(value) -> bool:
    """True for a well-formed Scryfall UUID (one malformed ID fails a whole batch)."""
    return isinstance(value, str) and bool(_UUID_RE.fullmatch(value.strip()))


def _wait_turn(path: str) -> None:
    """Reserve the next free request slot and sleep until it starts."""
    global _next_any, _next_strict
    strict = path.startswith(STRICT_PATHS)
    with _pace_lock:
        now = time.monotonic()
        start = max(now, _next_any, _next_strict if strict else 0.0)
        _next_any = start + MIN_INTERVAL
        if strict:
            _next_strict = start + STRICT_INTERVAL
    if start > now:
        time.sleep(start - now)


def _cool_down(resp) -> None:
    """After HTTP 429, hold back every request for as long as Scryfall asks."""
    global _next_any
    try:
        seconds = float(resp.headers.get('Retry-After') or COOLDOWN)
    except ValueError:
        seconds = COOLDOWN
    with _pace_lock:
        _next_any = max(_next_any, time.monotonic() + min(max(seconds, 1), 120))


def _request_with_retry(method: str, path: str, attempts: int = MAX_ATTEMPTS, **kwargs) -> dict | None:
    """GET/POST, retrying on HTTP 429, server errors and network errors.

    Returns the decoded JSON body, or None when Scryfall rejects the request
    (unknown card, invalid identifier). Raises :class:`ScryfallUnavailable`
    if no attempt got an answer.
    """
    kwargs.setdefault('headers', HEADERS)
    kwargs.setdefault('timeout', 15)

    problem = 'no response'
    for attempt in range(attempts):
        if attempts == 1 and _next_any - time.monotonic() > 5:
            raise ScryfallUnavailable('Scryfall asked us to slow down. Try again in a minute.')
        _wait_turn(path)
        try:
            resp = requests.request(method, f'{BASE_URL}{path}', **kwargs)
            if resp.status_code == 200:
                return resp.json()
            problem = f'HTTP {resp.status_code}'
            if resp.status_code == 429:
                _cool_down(resp)
            elif resp.status_code < 500:
                return None
            elif attempt < attempts - 1:
                time.sleep(attempt + 1)
        except (requests.RequestException, ValueError) as e:
            problem = e.__class__.__name__
            if attempt < attempts - 1:
                time.sleep(attempt + 1)

    raise ScryfallUnavailable(f'Scryfall is not responding ({problem}). Try again in a few minutes.')


def get_card_named(name: str, set_code: str = None) -> dict | None:
    """Fetch one card with ``/cards/named?fuzzy=`` (front face for DFCs), optionally in a set."""
    params = {'fuzzy': name.split(' // ')[0].strip()}
    if set_code:
        params['set'] = set_code.lower()
    return _request_with_retry('GET', '/cards/named', params=params)


def get_card_by_id(scryfall_id: str, attempts: int = MAX_ATTEMPTS) -> dict | None:
    """Fetch a card by its Scryfall UUID."""
    if not is_scryfall_id(scryfall_id):
        return None
    if scryfall_id in _CACHE:
        return _CACHE[scryfall_id]
    data = _request_with_retry('GET', f'/cards/{scryfall_id}', attempts=attempts)
    if data:
        _CACHE[scryfall_id] = data
    return data


def get_card_by_set_number(set_code: str, collector_number: str) -> dict | None:
    """Fetch one exact printing with ``/cards/<set>/<collector_number>``."""
    path = f'/cards/{quote(set_code.lower(), safe="")}/{quote(str(collector_number), safe="")}'
    return _request_with_retry('GET', path)


def printing_key(set_code: str, collector_number: str) -> tuple:
    """``card_map`` key for an exact printing (set + collector number)."""
    return ('#', (set_code or '').upper(), str(collector_number or '').lower())


def extract_image_uris(card: dict) -> tuple[str | None, str | None]:
    """Return ``(front, back)`` "normal"-size image URLs; back is None for single-faced cards."""
    front = None
    back = None

    if 'image_uris' in card:
        front = card['image_uris'].get('normal')
    elif 'card_faces' in card:
        faces = card['card_faces']
        if len(faces) >= 1 and 'image_uris' in faces[0]:
            front = faces[0]['image_uris'].get('normal')
        if len(faces) >= 2 and 'image_uris' in faces[1]:
            back = faces[1]['image_uris'].get('normal')

    return front, back


def flatten_card(card: dict) -> dict:
    """Map a Scryfall card object to ``Card`` column values."""
    front_img, back_img = extract_image_uris(card)
    faces = card.get('card_faces') or []

    # Reversible cards (Secret Lair) print the same card on both sides and are
    # named "X // X"; store them as "X" so they match X in decks. Their type,
    # mana value and text are only on the faces.
    name = card.get('name', '')
    halves = name.split(' // ')
    if card.get('layout') == 'reversible_card' and len(halves) == 2 and halves[0] == halves[1]:
        name = halves[0]
        faces = faces[:1]

    colors = card.get('colors')
    if colors is None:
        face_colors = {c for face in faces for c in face.get('colors') or []}
        colors = [c for c in 'WUBRG' if c in face_colors]
    color_identity = card.get('color_identity', [])

    oracle_text = card.get('oracle_text', '')
    if not oracle_text and faces:
        oracle_text = '\n//\n'.join(face.get('oracle_text', '') for face in faces)

    mana_cost = card.get('mana_cost', '')
    if not mana_cost and faces:
        mana_cost = faces[0].get('mana_cost', '')

    type_line = card.get('type_line') or ' // '.join(f['type_line'] for f in faces if f.get('type_line'))
    cmc = card.get('cmc')
    if cmc is None:
        cmc = (faces[0].get('cmc') if faces else None) or 0.0

    prices = card.get('prices') or {}

    def _price(key):
        value = prices.get(key)
        return float(value) if value else None

    price_usd = _price('usd')
    # Etched foils only have a usd_etched price; treat it as the foil price
    price_usd_foil = _price('usd_foil')
    if price_usd_foil is None:
        price_usd_foil = _price('usd_etched')
    price_tix = _price('tix')

    from .pricing import get_usd_to_cad_rate
    price_cad = round(price_usd * get_usd_to_cad_rate(), 2) if price_usd is not None else None
    has_price = price_usd is not None or price_usd_foil is not None

    return {
        'scryfall_id': card.get('id'),
        'name': name,
        'set_code': card.get('set', '').upper(),
        'set_name': card.get('set_name', ''),
        'collector_number': card.get('collector_number', ''),
        'image_uri': front_img,
        'image_uri_back': back_img,
        'colors': ','.join(colors),
        'color_identity': ','.join(color_identity),
        'type_line': type_line,
        'mana_cost': mana_cost,
        'oracle_text': oracle_text,
        'rarity': card.get('rarity', ''),
        'cmc': cmc,
        'keywords': ','.join(card.get('keywords', [])),
        'price_usd': price_usd,
        'price_usd_foil': price_usd_foil,
        'price_cad': price_cad,
        'price_market3': price_tix,
        'prices_updated_at': datetime.utcnow() if has_price else None,
    }


def lookup_cards_bulk(entries: list[dict]) -> dict:
    """Resolve many cards with ``/cards/collection``, 75 per request.

    Each entry has ``scryfall_id`` or ``name`` (+ optional ``set_code`` and
    ``collector_number``). With a set and collector number the exact printing
    is requested. Duplicate identifiers are sent once; an unknown set +
    collector number is retried by name + set, and a name not found in its set
    is retried by name alone.

    Returns flattened cards keyed by Scryfall ID, :func:`printing_key`,
    ``(name_lower, SET)`` and ``(name_lower, None)``; double-faced cards are
    also keyed by front face. Raises :class:`ScryfallUnavailable` in an outage.
    """
    if not entries:
        return {}

    card_map = {}

    def _store_card(card_obj):
        flat = flatten_card(card_obj)
        sid = flat['scryfall_id']
        name_lower = flat['name'].lower()
        set_code = flat['set_code']

        if sid:
            card_map[sid] = flat
        if set_code and flat['collector_number']:
            card_map[printing_key(set_code, flat['collector_number'])] = flat
        card_map[(name_lower, set_code)] = flat
        card_map[(name_lower, None)] = flat

        # Also key double-faced / split cards by their front face
        if ' // ' in flat['name']:
            front = flat['name'].split(' // ')[0].strip().lower()
            card_map[(front, set_code)] = flat
            card_map[(front, None)] = flat

    identifiers = []
    seen = set()
    # (set, collector_number) → name, to retry printings Scryfall doesn't know
    printing_names = {}
    for e in entries:
        if is_scryfall_id(e.get('scryfall_id')):
            item = {'id': e['scryfall_id']}
        elif e.get('set_code') and e.get('collector_number'):
            item = {'set': e['set_code'].lower(), 'collector_number': str(e['collector_number'])}
            printing_names[(item['set'], item['collector_number'].lower())] = e['name'].split(' // ')[0].strip()
        else:
            item = {'name': e['name'].split(' // ')[0].strip()}
            if e.get('set_code'):
                item['set'] = e['set_code'].lower()
        key = tuple(sorted(item.items()))
        if key not in seen:
            seen.add(key)
            identifiers.append(item)

    for start in range(0, len(identifiers), BATCH_SIZE):
        chunk_ids = identifiers[start:start + BATCH_SIZE]

        data = _request_with_retry('POST', '/cards/collection', json={'identifiers': chunk_ids})
        if data:
            for card in data.get('data', []):
                _store_card(card)

            # Retry misses more loosely: an unknown set + collector number by
            # name + set, a name not found in its set by name alone
            retry_ids = []
            for nf in data.get('not_found', []):
                if nf.get('collector_number') and nf.get('set'):
                    name = printing_names.get((nf['set'].lower(), str(nf['collector_number']).lower()))
                    if name:
                        retry_ids.append({'name': name, 'set': nf['set'].lower()})
                elif nf.get('set') and nf.get('name'):
                    retry_ids.append({'name': nf['name']})
            retry_ids = list({tuple(sorted(r.items())): r for r in retry_ids}.values())

            if retry_ids:
                r2 = _request_with_retry('POST', '/cards/collection', json={'identifiers': retry_ids})
                if r2:
                    for card in r2.get('data', []):
                        _store_card(card)

    return card_map
