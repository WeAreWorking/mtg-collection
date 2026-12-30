"""Printings that more decks use than I own copies of, and which decks hold the real ones.

The other decks need a stand-in. A real copy stays with its deck (``PrintingHome``)
until it is moved here, whatever is edited in the decks meanwhile.
"""
from sqlalchemy.exc import SQLAlchemyError

from . import db
from .models import Card, CardHome, Deck, DeckCard, PrintingHome


def _printing(row):
    """What tells real copies apart: the card, its printing and its finish."""
    return (row.name, row.scryfall_id or '', bool(row.foil))


def _owned():
    """Every printing I own: ``{printing: {card, quantity, boxes}}``, the oldest first."""
    owned = {}
    for card in Card.query.order_by(Card.id).all():
        entry = owned.setdefault(_printing(card), {'card': card, 'quantity': 0, 'boxes': set()})
        entry['quantity'] += card.quantity or 0
        entry['boxes'].add((card.storage_location or '').strip().lower())
    return {printing: entry for printing, entry in owned.items() if entry['quantity'] > 0}


def _uses(owned):
    """Copies each deck uses: ``{printing: {deck id: copies}}``, the deck that had it first in front.

    Copies of a printing I don't own (from an imported list) count as free copies of
    the same card, and as its first printing once those run out.
    """
    uses, unowned = {}, []

    def use(printing, deck_id, copies):
        decks = uses.setdefault(printing, {})
        decks[deck_id] = decks.get(deck_id, 0) + copies

    for dc in DeckCard.query.order_by(DeckCard.id).all():
        copies = max(1, dc.quantity or 1)
        if _printing(dc) in owned:
            use(_printing(dc), dc.deck_id, copies)
        else:
            unowned.append((dc.name, dc.deck_id, copies))

    for name, deck_id, copies in unowned:
        printings = [printing for printing in owned if printing[0] == name]
        for printing in printings:
            free = owned[printing]['quantity'] - sum(uses.get(printing, {}).values())
            taken = min(copies, max(0, free))
            if taken:
                use(printing, deck_id, taken)
                copies -= taken
        if copies and printings:
            use(printings[0], deck_id, copies)
    return uses


def needs_sharing() -> list[dict]:
    """Owned printings used by several decks that together need more copies than I own.

    Each entry has ``name, scryfall_id, foil, set_code, collector_number, image_uri,
    owned, needed`` and ``decks``: ``id, name, quantity`` and ``real``, the number of
    real copies in that deck.
    """
    deck_names = {d.id: d.name for d in Deck.query.all()}
    owned = _owned()
    uses = _uses(owned)
    printings_owned = {}
    for name, _, _ in owned:
        printings_owned[name] = printings_owned.get(name, 0) + 1

    ranks = {(_printing(h), h.deck_id): h.rank for h in PrintingHome.query.all()}
    old_ranks = {(h.name, h.deck_id): h.rank for h in CardHome.query.all()}
    result, new_homes = [], []
    for printing in sorted(uses, key=lambda p: (p[0].lower(), p)):
        decks, entry = uses[printing], owned[printing]
        if len(decks) < 2 or entry['quantity'] >= sum(decks.values()):
            continue
        name, scryfall_id, foil = printing

        def first_claim(deck_id):
            # A home from before printings were told apart only says something about a
            # card with one printing. Then a deck whose own box holds it, then the oldest.
            old = old_ranks.get((name, deck_id)) if printings_owned[name] == 1 else None
            return (old is None, -(old or 0), f'deck: {deck_names[deck_id]}'.lower() not in entry['boxes'])

        known = sorted((d for d in decks if (printing, d) in ranks), key=lambda d: -ranks[printing, d])
        others = sorted((d for d in decks if (printing, d) not in ranks), key=first_claim)
        lowest = min((ranks[printing, d] for d in known), default=1)
        left, rows = entry['quantity'], []
        for deck_id in known + others:
            real = min(left, decks[deck_id])
            left -= real
            rows.append({'id': deck_id, 'name': deck_names[deck_id], 'quantity': decks[deck_id], 'real': real})
            if real and deck_id in others:
                lowest -= 1
                new_homes.append(PrintingHome(name=name, scryfall_id=scryfall_id, foil=foil,
                                              deck_id=deck_id, rank=lowest))
        card = entry['card']
        result.append({'name': name, 'scryfall_id': scryfall_id, 'foil': foil,
                       'set_code': card.set_code, 'collector_number': card.collector_number,
                       'image_uri': card.image_uri, 'owned': entry['quantity'],
                       'needed': sum(decks.values()), 'decks': rows})

    if new_homes:
        # Remembered from now on: deck rows get new ids when edited, so their order can change
        try:
            db.session.add_all(new_homes)
            db.session.commit()
        except SQLAlchemyError:
            db.session.rollback()   # another tab was first, or the database is busy: next time
    return result


def move_home(name: str, scryfall_id: str, foil: bool, deck_id: int) -> bool:
    """Give a deck the first claim on the real copies. False if it doesn't use the printing."""
    if deck_id not in _uses(_owned()).get((name, scryfall_id, foil), {}):
        return False
    homes = PrintingHome.query.filter_by(name=name, scryfall_id=scryfall_id, foil=foil).all()
    home = next((h for h in homes if h.deck_id == deck_id), None)
    top = max((h.rank for h in homes), default=0)
    if home is None:
        home = PrintingHome(name=name, scryfall_id=scryfall_id, foil=foil, deck_id=deck_id)
        db.session.add(home)
    home.rank = top + 1
    db.session.commit()
    return True
