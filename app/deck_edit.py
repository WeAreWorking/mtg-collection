"""Deck rules, the deck view and deck changes. Shared with ``routes.py``, so never import from it.

Every change to a deck is a list of deltas: signed numbers of copies on slots,
where a slot is one printing and finish of a card in one section. Undoing a
change applies the same deltas with the signs flipped.
"""
import re

from . import db
from .models import Card, Deck, DeckCard

WUBRG = ('W', 'U', 'B', 'R', 'G')
_ANY_NUMBER_RE = re.compile(r'a deck can have (any number of|up to \w+) cards named', re.IGNORECASE)


# ── Rules ────────────────────────────────────────────────────────────────────

def parse_color_identity(value):
    """Parse "W,U" / ["W","U"] / None into a set of WUBRG letters."""
    if value is None:
        return set()
    if isinstance(value, (list, tuple, set)):
        parts = list(value)
    else:
        parts = str(value).split(',')
    result = set()
    for p in parts:
        c = str(p).strip().upper()
        if c in WUBRG:
            result.add(c)
    return result


def get_commander_identity(deck):
    """Commander colour identity set for a Deck, or None if no commander set."""
    try:
        return deck.commander_color_identity()
    except Exception:
        # Fallback for databases created before DeckCard.color_identity existed
        cmds = DeckCard.query.filter_by(deck_id=deck.id, is_commander=True).all()
        if not cmds:
            return None
        identity = set()
        for dc in cmds:
            col = Card.query.filter_by(name=dc.name).first()
            if col is not None and col.color_identity:
                identity.update(parse_color_identity(col.color_identity))
            elif dc.colors:
                identity.update(parse_color_identity(dc.colors))
        return identity


def deck_card_identity(dc, owned=None):
    """Colour identity of a DeckCard: stored value, else the collection row, else its colours.

    ``owned`` is the collection rows of that name, if the caller already has them.
    """
    if (dc.color_identity or '').strip():
        return parse_color_identity(dc.color_identity)
    if owned is None:
        col = Card.query.filter_by(name=dc.name).first()
    else:
        col = owned[0] if owned else None
    if col is not None and col.color_identity is not None:
        return parse_color_identity(col.color_identity)
    return parse_color_identity(dc.colors)


def is_commander_deck(deck):
    try:
        return deck.is_commander_format()
    except Exception:
        fmt = (deck.format or '').strip().lower()
        return 'commander' in fmt or 'edh' in fmt or not fmt or fmt.isdigit()


def color_identity_legal(card_identity, commander_identity):
    """True when card_identity is a subset of commander_identity (colourless ⊆ anything)."""
    if commander_identity is None:
        return True
    return set(card_identity or set()).issubset(set(commander_identity or set()))


def allows_many(type_line, oracle_text):
    """True for cards a Commander deck may hold more than one of."""
    type_line = type_line or ''
    if 'Basic' in type_line and 'Land' in type_line:
        return True
    return bool(_ANY_NUMBER_RE.search(oracle_text or ''))


def first_known(owned, field):
    """``field`` from the first of the ``owned`` copies that has it, else None."""
    return next((value for value in (getattr(c, field) for c in owned) if value), None)


def owned_allows_many(type_line, owned):
    """:func:`allows_many`, with what is missing taken from the ``owned`` copies."""
    return allows_many(type_line or first_known(owned, 'type_line'), first_known(owned, 'oracle_text'))


def is_land(type_line):
    """True when either face is a land. A whole word, so a Lander is not one."""
    return 'Land' in (type_line or '').split()


# ── Deck view ────────────────────────────────────────────────────────────────

def decks_in_order():
    """All decks in the reuse order: the first one lends its printings first. Decks without a place go last."""
    return Deck.query.order_by(Deck.reuse_rank.is_(None), Deck.reuse_rank, Deck.id).all()


def set_deck_order(ids):
    """Save the reuse order. ``ids`` must be every deck once."""
    decks = {deck.id: deck for deck in Deck.query.all()}
    if not isinstance(ids, list) or any(type(i) is not int for i in ids):
        raise DeckEditError('ids must be a list of deck ids.', 'ids')
    if len(ids) != len(decks) or set(ids) != decks.keys():
        raise DeckEditError('Your decks have changed. Reload the page and try again.', 'stale', 409)
    for rank, deck_id in enumerate(ids):
        decks[deck_id].reuse_rank = rank


def printing_uses(names):
    """Which decks use each printing: ``(scryfall_id, foil)`` → ``[{id, name, quantity, order}]``, by deck name.

    ``order`` is the deck's place in the reuse order, from 0.
    """
    order = {deck.id: place for place, deck in enumerate(decks_in_order())}
    uses = {}
    rows = (db.session.query(DeckCard.scryfall_id, DeckCard.foil, Deck.id, Deck.name, DeckCard.quantity)
            .join(Deck, Deck.id == DeckCard.deck_id)
            .filter(DeckCard.name.in_(names), DeckCard.scryfall_id.isnot(None))
            .order_by(Deck.name, Deck.id))
    for scryfall_id, foil, deck_id, deck_name, quantity in rows:
        decks = uses.setdefault((scryfall_id, bool(foil)), {})
        deck = decks.setdefault(deck_id, {'id': deck_id, 'name': deck_name, 'quantity': 0, 'order': order[deck_id]})
        deck['quantity'] += max(1, quantity or 1)
    return {printing: list(decks.values()) for printing, decks in uses.items()}


def printings_of(owned, uses):
    """Owned copies of one card per printing and finish, added up over storage locations.

    ``uses`` comes from ``printing_uses``. ``boxes`` are the storage locations, which
    say nothing about the decks: they stay the same when a deck is edited.
    """
    printings = {}
    for card in owned:
        ident = card.scryfall_id or (card.set_code, card.collector_number)
        key = (ident, bool(card.foil))
        if key not in printings:
            printings[key] = {
                'id': card.id,
                'scryfall_id': card.scryfall_id,
                'set_code': card.set_code,
                'set_name': card.set_name,
                'collector_number': card.collector_number,
                'foil': bool(card.foil),
                'quantity': 0,
                'image_uri': card.image_uri,
                'boxes': [],
                'decks': uses.get((card.scryfall_id, bool(card.foil)), []),
            }
        printings[key]['quantity'] += card.quantity or 0
        box = (card.storage_location or '').strip()
        if box and box not in printings[key]['boxes']:
            printings[key]['boxes'].append(box)
    return list(printings.values())


def deck_view(deck):
    """Every DeckCard of ``deck`` with what the deck page needs about it.

    The collection and the other decks are each read once, whatever the deck size.
    """
    cards = DeckCard.query.filter_by(deck_id=deck.id).all()
    names = {dc.name for dc in cards}

    owned = {}
    for card in Card.query.filter(Card.name.in_(names)).order_by(Card.id).all():
        owned.setdefault(card.name, []).append(card)

    other_decks = {}
    rows = (db.session.query(DeckCard.name, Deck.id, Deck.name)
            .join(Deck, Deck.id == DeckCard.deck_id)
            .filter(DeckCard.name.in_(names), Deck.id != deck.id)
            .distinct()
            .order_by(Deck.name, Deck.id))
    for card_name, _, deck_name in rows:
        other_decks.setdefault(card_name, []).append(deck_name)

    commander_identity = get_commander_identity(deck) if is_commander_deck(deck) else None
    uses = printing_uses(names)

    view = []
    for dc in cards:
        copies = owned.get(dc.name, [])
        same_printing = next((c for c in copies if dc.scryfall_id and c.scryfall_id == dc.scryfall_id), None)
        view.append({
            **dc.to_dict(),
            'collector_number': same_printing.collector_number if same_printing else None,
            'total_owned': sum(c.quantity or 0 for c in copies),
            'allows_many': owned_allows_many(dc.type_line, copies),
            'legal': bool(dc.is_commander) or color_identity_legal(
                deck_card_identity(dc, copies), commander_identity),
            'other_decks': other_decks.get(dc.name, []),
            'printings': printings_of(copies, uses),
        })
    return view


# ── Changes ──────────────────────────────────────────────────────────────────

_TEXT_FIELDS = ('scryfall_id', 'set_code', 'image_uri', 'type_line', 'mana_cost', 'colors', 'color_identity')
_FLAG_FIELDS = ('foil', 'is_commander', 'is_sideboard')
_MAX_UNDO_DELTAS = 200   # an add can use many printings, see _fill
_MAX_QTY = 1_000_000   # far above any deck, and small enough for the database


class DeckEditError(Exception):
    """A refused deck edit. ``details`` are extra fields for the JSON answer."""

    def __init__(self, message, code, status=400, **details):
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.details = details


def _copies(dc):
    """Copies in a row. A row without a number counts as one, as on the deck page."""
    return max(1, dc.quantity or 1)


# The same count in SQL, for queries over many rows
COPIES_SQL = db.func.max(1, db.func.coalesce(DeckCard.quantity, 1))


def _row_slot(dc):
    return (dc.name, dc.scryfall_id, bool(dc.foil), bool(dc.is_commander), bool(dc.is_sideboard))


def _delta_slot(delta):
    return (delta['name'], delta['scryfall_id'], delta['foil'], delta['is_commander'], delta['is_sideboard'])


def _delta(card, qty, is_commander, is_sideboard):
    """``qty`` copies of the printing of ``card`` (a Card or a DeckCard) in a section.

    Holds every field of the row, so that an undo can create it again.
    """
    return {
        'name': card.name,
        **{field: getattr(card, field) for field in _TEXT_FIELDS},
        'foil': bool(card.foil),
        'is_commander': bool(is_commander),
        'is_sideboard': bool(is_sideboard),
        'qty': qty,
    }


def _net(deltas):
    """One delta per slot, leaving out slots that end up unchanged."""
    slots = {}
    for delta in deltas:
        slot = _delta_slot(delta)
        if slot in slots:
            slots[slot]['qty'] += delta['qty']
        else:
            slots[slot] = dict(delta)
    return [delta for delta in slots.values() if delta['qty']]


def _slot_rows(deck, names):
    """The deck's rows of these cards by slot, oldest first.

    :func:`merge_duplicate_rows` keeps this to one row per slot. A list still
    counts every copy if a merge at startup failed.
    """
    rows = {}
    for dc in DeckCard.query.filter(DeckCard.deck_id == deck.id, DeckCard.name.in_(names)).order_by(DeckCard.id):
        rows.setdefault(_row_slot(dc), []).append(dc)
    return rows


def _find_row(deck, delta):
    rows = _slot_rows(deck, [delta['name']]).get(_delta_slot(delta))
    return rows[0] if rows else None


def merge_duplicate_rows(deck_id=None):
    """Merge rows for the same slot into the oldest one, in one deck or in all of them.

    Edits work on slots, so two rows for one slot could not be told apart. The
    caller commits. Returns the number of rows merged away.
    """
    query = DeckCard.query.order_by(DeckCard.id)
    if deck_id is not None:
        query = query.filter_by(deck_id=deck_id)
    keep = {}
    merged = 0
    for dc in query.all():
        target = keep.setdefault((dc.deck_id, _row_slot(dc)), dc)
        if target is not dc:
            target.quantity = (target.quantity or 0) + (dc.quantity or 0)
            # The deck totals leave out rows with a blank section, so don't keep one
            target.is_commander = bool(target.is_commander)
            target.is_sideboard = bool(target.is_sideboard)
            db.session.delete(dc)
            merged += 1
    return merged


def apply_deltas(deck, deltas):
    """Add and remove copies. Raises before writing anything if a slot has too few."""
    deltas = _net(deltas)
    rows = _slot_rows(deck, {delta['name'] for delta in deltas})

    for delta in deltas:
        if sum(_copies(dc) for dc in rows.get(_delta_slot(delta), [])) + delta['qty'] < 0:
            raise DeckEditError(
                f'The deck no longer has enough copies of "{delta["name"]}" for this. '
                'If you changed that card again later, undo the later change first.', 'conflict', 409)

    for delta in deltas:
        slot_rows = rows.get(_delta_slot(delta), [])
        qty = delta['qty']
        if qty > 0 and slot_rows:
            slot_rows[0].quantity = _copies(slot_rows[0]) + qty
        elif qty > 0:
            fields = {k: v for k, v in delta.items() if k != 'qty'}
            db.session.add(DeckCard(deck_id=deck.id, quantity=qty, **fields))
        else:
            for dc in slot_rows:
                taken = min(-qty, _copies(dc))
                qty += taken
                if taken == _copies(dc):
                    db.session.delete(dc)
                elif taken:
                    dc.quantity = _copies(dc) - taken
    db.session.flush()


def invert(deltas):
    """The deltas that undo ``deltas``."""
    return [{**delta, 'qty': -delta['qty']} for delta in deltas]


def _add_collector_numbers(deltas):
    """Give each delta the number of its printing, or None if it isn't owned. Only for showing."""
    ids = {delta['scryfall_id'] for delta in deltas if delta['scryfall_id']}
    rows = (db.session.query(Card.scryfall_id, Card.collector_number)
            .filter(Card.scryfall_id.in_(ids)))
    numbers = {scryfall_id: number for scryfall_id, number in rows if number}
    for delta in deltas:
        delta['collector_number'] = numbers.get(delta['scryfall_id'])


def _change(deck, deltas):
    """Apply ``deltas`` and describe them for the browser, which keeps them for undo."""
    apply_deltas(deck, deltas)
    deltas = _net(deltas)
    _add_collector_numbers(deltas)
    if len({delta['name'] for delta in deltas}) > 1:
        kind = 'swap'
    elif len({delta['qty'] > 0 for delta in deltas}) < 2:
        kind = 'qty'   # also when the copies are of several printings
    elif len({(delta['is_commander'], delta['is_sideboard']) for delta in deltas}) > 1:
        kind = 'section'
    elif len(deltas) > 1:
        kind = 'printing'
    else:
        kind = 'qty'
    return {'deck_id': deck.id, 'kind': kind, 'deltas': deltas}


def _check_colors(name, card_identity, commander_identity):
    if color_identity_legal(card_identity, commander_identity):
        return
    card_colors = ', '.join(sorted(card_identity)) or 'colourless'
    allowed = ', '.join(sorted(commander_identity)) or 'colourless'
    raise DeckEditError(
        f'"{name}" ({card_colors}) is not legal in this deck: commander colour identity is {allowed}.',
        'color_identity',
        card_color_identity=sorted(card_identity),
        commander_color_identity=sorted(commander_identity))


def _check_copies(deck, name, type_line, added):
    """A Commander deck holds one of each card, counted over all sections."""
    if added <= 0 or not is_commander_deck(deck):
        return
    held = sum(_copies(dc) for dc in DeckCard.query.filter_by(deck_id=deck.id, name=name))
    if held + added <= 1:
        return
    owned = Card.query.filter_by(name=name).order_by(Card.id).all()
    if not owned_allows_many(type_line, owned):
        raise DeckEditError(f'A Commander deck can only have one "{name}".', 'duplicate')


def _room(deck, card):
    """``(owned, held)``: copies of a printing and finish I own, and how many this deck has in all sections.

    Old rows may not say which printing they are. Those count every copy of the card.
    """
    def same(row):
        return card.scryfall_id is None or (row.scryfall_id, bool(row.foil)) == (card.scryfall_id, bool(card.foil))
    owned = sum(c.quantity or 0 for c in Card.query.filter_by(name=card.name) if same(c))
    held = sum(_copies(dc) for dc in DeckCard.query.filter_by(deck_id=deck.id, name=card.name) if same(dc))
    return owned, held


def _check_owned(deck, card, added):
    """One deck can't use more of a printing than I own. Other decks may share the same copies."""
    owned, held = _room(deck, card)
    if added <= 0 or held + added <= owned:
        return
    number = db.session.query(Card.collector_number).filter_by(scryfall_id=card.scryfall_id).limit(1).scalar()
    printing = ' '.join(filter(None, [card.set_code, number, 'foil' if card.foil else '']))
    used = f', and this deck already has {held}' if held else ''
    raise DeckEditError(f'You own {owned} of "{card.name}" {printing}{used}. Choose another printing.', 'owned_copies')


def _fill(deck, card, qty, fill):
    """Spread ``qty`` copies over the printings I own: ``[(collection row, copies)]``.

    With ``fill`` "chosen", the printing of ``card`` is used up first. Then come the
    copies that other decks have, deck by deck in the reuse order, and then the rest.
    """
    if fill not in ('chosen', 'shared'):
        raise DeckEditError('fill must be "chosen" or "shared".', 'fill')
    owned = Card.query.filter_by(name=card.name).order_by(Card.id).all()
    rows = {c.id: c for c in owned}
    printings = printings_of(owned, printing_uses([card.name]))
    held = {p['id']: sum(d['quantity'] for d in p['decks'] if d['id'] == deck.id) for p in printings}

    steps = []   # (printing, copies this deck may have of it by then)
    if fill == 'chosen':
        chosen = (card.scryfall_id, bool(card.foil))
        steps += [(p, p['quantity']) for p in printings if (p['scryfall_id'], p['foil']) == chosen]
    lent = [(d['order'], p, min(d['quantity'], p['quantity'])) for p in printings for d in p['decks'] if d['id'] != deck.id]
    steps += [(p, most) for _, p, most in sorted(lent, key=lambda step: step[0])]
    steps += [(p, p['quantity']) for p in printings]

    taken, left = {}, qty
    for p, most in steps:
        copies = min(left, most - held[p['id']] - taken.get(p['id'], 0))
        if copies > 0:
            taken[p['id']] = taken.get(p['id'], 0) + copies
            left -= copies
    if left:
        total = sum(p['quantity'] for p in printings)
        in_deck = sum(held.values())
        used = f', and this deck already has {in_deck}' if in_deck else ''
        raise DeckEditError(f'You own {total} of "{card.name}"{used}.', 'owned_copies')
    return [(rows[printing], copies) for printing, copies in taken.items()]


def check_can_add(deck, card, qty, is_commander, removing=None, removing_qty=0):
    """Raise if the deck's format forbids ``qty`` copies of ``card`` (a collection row).

    ``removing`` is the deck row that loses ``removing_qty`` copies in the same change.
    """
    # Colour identity applies to the 99; commanders define the identity themselves
    if is_commander_deck(deck) and not is_commander:
        _check_colors(card.name, parse_color_identity(card.color_identity), get_commander_identity(deck))
    freed = removing_qty if removing is not None and removing.name == card.name else 0
    _check_copies(deck, card.name, card.type_line, qty - freed)


def _check_quantity(quantity):
    if abs(quantity) > _MAX_QTY:
        raise DeckEditError('That quantity is too large.', 'quantity')


def _check_count(count, available):
    if not 1 <= count <= available:
        raise DeckEditError(f'Choose between 1 and {available} copies.', 'count')


def add_card(deck, card, qty, is_commander, is_sideboard, pinned, fill=None):
    """Add copies of an owned card. Returns ``(row, change, created)``.

    Unless the printing was ``pinned``, they join the row this card already has in that
    section, or use the first printing with enough copies left if that one has too few.
    With ``fill`` they can be of several printings, see :func:`_fill`; the row is then the first one.
    """
    _check_quantity(qty)
    qty = max(1, qty)
    check_can_add(deck, card, qty, is_commander)
    if fill is not None:
        deltas = [_delta(c, n, is_commander, is_sideboard) for c, n in _fill(deck, card, qty, fill)]
        created = _find_row(deck, deltas[0]) is None
        change = _change(deck, deltas)
        return _find_row(deck, deltas[0]), change, created
    printing = card
    if not pinned:
        printing = (DeckCard.query
                    .filter_by(deck_id=deck.id, name=card.name, is_commander=is_commander, is_sideboard=is_sideboard)
                    .order_by(DeckCard.id).first()) or card
        choices = [printing, *Card.query.filter_by(name=card.name).order_by(Card.id)]
        rooms = ((choice, *_room(deck, choice)) for choice in choices)
        printing = next((choice for choice, owned, held in rooms if held + qty <= owned), printing)
    _check_owned(deck, printing, qty)
    delta = _delta(printing, qty, is_commander, is_sideboard)
    created = _find_row(deck, delta) is None
    change = _change(deck, [delta])
    return _find_row(deck, delta), change, created


def edit_card(deck, dc, quantity, is_commander, is_sideboard, card=None, count=1):
    """Set a row's quantity and section, and give ``count`` of its copies the printing of ``card``.

    Returns ``(row, change, merged)``: the row is None when the quantity is 0,
    and ``merged`` tells whether a section move joined a row that was there.
    """
    if quantity is not None:
        _check_quantity(quantity)
    before = _copies(dc)
    total = before if quantity is None else max(0, quantity)
    remove = _delta(dc, -before, dc.is_commander, dc.is_sideboard)
    if total == 0:
        return None, _change(deck, [remove]), False

    if card is None:
        count = 0
    else:
        if card.name != dc.name:
            raise DeckEditError(f'That is not a printing of "{dc.name}".', 'other_card')
        _check_count(count, total)
    _check_copies(deck, dc.name, dc.type_line, total - before)
    if card is None or (card.scryfall_id, bool(card.foil)) == (dc.scryfall_id, bool(dc.foil)):
        _check_owned(deck, dc, total - before)
    else:
        _check_owned(deck, dc, total - before - count)
        _check_owned(deck, card, count)

    # A card entering the mainboard (from the sideboard, or a demoted commander)
    # must fit the colour identity of the commanders that remain.
    entering_mainboard = not is_commander and not is_sideboard and (dc.is_commander or dc.is_sideboard)
    if entering_mainboard and is_commander_deck(deck):
        others = DeckCard.query.filter(
            DeckCard.deck_id == deck.id, DeckCard.is_commander.is_(True), DeckCard.id != dc.id).all()
        if others:
            _check_colors(dc.name, deck_card_identity(dc), set().union(*map(deck_card_identity, others)))

    keep = _delta(dc, total - count, is_commander, is_sideboard)
    deltas = [remove, keep]
    if card is not None:
        deltas.append(_delta(card, count, is_commander, is_sideboard))
    result = keep if keep['qty'] else deltas[-1]
    moved = (is_commander, is_sideboard) != (bool(dc.is_commander), bool(dc.is_sideboard))
    merged = moved and _find_row(deck, result) is not None
    change = _change(deck, deltas)
    return _find_row(deck, result), change, merged


def swap_card(deck, dc, card, count, fill=None):
    """Replace ``count`` copies of a row with an owned card, in the same section.

    With ``fill`` another card can come in as several printings, see :func:`_fill`.
    """
    _check_count(count, _copies(dc))
    remove = _delta(dc, -count, dc.is_commander, dc.is_sideboard)
    put = _delta(card, count, dc.is_commander, dc.is_sideboard)
    if _delta_slot(put) == _delta_slot(remove):
        raise DeckEditError(f'The deck already uses that printing of "{dc.name}".', 'same_printing')
    if card.name != dc.name:   # the same name is a printing change, which adds nothing
        check_can_add(deck, card, count, bool(dc.is_commander), dc, count)
        if fill is not None:
            puts = [_delta(c, n, dc.is_commander, dc.is_sideboard) for c, n in _fill(deck, card, count, fill)]
            change = _change(deck, [remove, *puts])
            return _find_row(deck, puts[0]), change
    _check_owned(deck, card, count)
    change = _change(deck, [remove, put])
    return _find_row(deck, put), change


def _is_text(value):
    """True for text the database can store; JSON can also carry half a character."""
    try:
        value.encode('utf-8')
    except (AttributeError, UnicodeEncodeError):
        return False
    return True


def check_expected(dc, expect):
    """Refuse an edit from a page that is out of date.

    The quantity it sends would be wrong, and SQLite can give a deleted row's id
    to another card.
    """
    fields = {'name', 'scryfall_id', *_FLAG_FIELDS, 'quantity'}
    if (not isinstance(expect, dict) or not fields <= expect.keys()
            or not _is_text(expect['name'])
            or not (expect['scryfall_id'] is None or _is_text(expect['scryfall_id']))
            or not all(isinstance(expect[f], bool) for f in _FLAG_FIELDS)
            or type(expect['quantity']) is not int):
        raise DeckEditError('expect must describe the whole deck row.', 'expect')
    if _delta_slot(expect) != _row_slot(dc) or expect['quantity'] != _copies(dc):
        raise DeckEditError('The deck changed since this page loaded it. Reload the deck and try again.', 'stale', 409)


def _valid_delta(delta):
    """The browser sends deltas back to us, so check them like any other input."""
    if not isinstance(delta, dict) or not {'name', 'qty', *_TEXT_FIELDS, *_FLAG_FIELDS} <= delta.keys():
        return False
    qty = delta['qty']
    return (_is_text(delta['name']) and bool(delta['name'].strip())
            and all(delta[f] is None or _is_text(delta[f]) for f in _TEXT_FIELDS)
            and all(isinstance(delta[f], bool) for f in _FLAG_FIELDS)
            and type(qty) is int and qty != 0 and abs(qty) <= _MAX_QTY)


def undo(deck, deltas):
    """Apply the opposite of an earlier change. The rules for adding cards don't apply to going back."""
    if (not isinstance(deltas, list) or not 1 <= len(deltas) <= _MAX_UNDO_DELTAS
            or not all(_valid_delta(delta) for delta in deltas)):
        raise DeckEditError('That is not a change that can be undone.', 'bad_deltas')
    fields = ('name', *_TEXT_FIELDS, *_FLAG_FIELDS, 'qty')
    opposite = _net(invert([{field: delta[field] for field in fields} for delta in deltas]))

    returning = {delta['name'] for delta in opposite if delta['qty'] > 0}
    owned = {name for (name,) in db.session.query(Card.name).filter(Card.name.in_(returning))}
    if returning - owned:
        names = ', '.join(f'"{name}"' for name in sorted(returning - owned))
        raise DeckEditError(f'{names} can\'t go back in the deck: no longer in your collection.', 'not_owned', 409)
    return _change(deck, opposite)
