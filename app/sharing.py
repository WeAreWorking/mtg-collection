"""Cards that more decks use than I own copies of, and which decks hold the real ones.

The other decks need a stand-in. A real copy stays with its deck (``CardHome``)
until it is moved here, whatever is edited in the decks meanwhile.
"""
from sqlalchemy.exc import SQLAlchemyError

from . import db
from .models import Card, CardHome, Deck, DeckCard


def needs_sharing() -> list[dict]:
    """Owned cards used by several decks that together need more copies than I own.

    Each entry has ``name, image_uri, owned, needed`` and ``decks``: ``id, name,
    quantity`` and ``real``, the number of real copies in that deck.
    """
    decks = {d.id: d.name for d in Deck.query.all()}
    needed = {}   # card name → {deck id: copies}, the deck that had the card first in front
    for dc in DeckCard.query.order_by(DeckCard.id).all():
        uses = needed.setdefault(dc.name, {})
        uses[dc.deck_id] = uses.get(dc.deck_id, 0) + max(1, dc.quantity or 1)

    owned, images, boxes = {}, {}, {}
    shared = [name for name, uses in needed.items() if len(uses) > 1]
    for c in Card.query.filter(Card.name.in_(shared)).order_by(Card.id).all():
        owned[c.name] = owned.get(c.name, 0) + (c.quantity or 0)
        images.setdefault(c.name, c.image_uri)
        boxes.setdefault(c.name, set()).add((c.storage_location or '').strip().lower())

    ranks = {(h.name, h.deck_id): h.rank for h in CardHome.query.all()}
    result, new_homes = [], []
    for name in sorted(shared, key=str.lower):
        uses = needed[name]
        if not 0 < owned.get(name, 0) < sum(uses.values()):
            continue
        # Known homes first, then a deck whose own box holds the card, then the oldest
        known = sorted((d for d in uses if (name, d) in ranks), key=lambda d: -ranks[name, d])
        others = sorted((d for d in uses if (name, d) not in ranks),
                        key=lambda d: f'deck: {decks[d]}'.lower() not in boxes[name])
        lowest = min((ranks[name, d] for d in known), default=1)
        left, rows = owned[name], []
        for deck_id in known + others:
            real = min(left, uses[deck_id])
            left -= real
            rows.append({'id': deck_id, 'name': decks[deck_id], 'quantity': uses[deck_id], 'real': real})
            if real and deck_id in others:
                lowest -= 1
                new_homes.append(CardHome(name=name, deck_id=deck_id, rank=lowest))
        result.append({'name': name, 'image_uri': images[name], 'owned': owned[name],
                       'needed': sum(uses.values()), 'decks': rows})

    if new_homes:
        # Remembered from now on: deck rows get new ids when edited, so their order can change
        try:
            db.session.add_all(new_homes)
            db.session.commit()
        except SQLAlchemyError:
            db.session.rollback()   # another tab was first, or the database is busy: next time
    return result


def move_home(name: str, deck_id: int) -> bool:
    """Give a deck the first claim on the real copies. False if it doesn't use the card."""
    if not DeckCard.query.filter_by(name=name, deck_id=deck_id).first():
        return False
    top = db.session.query(db.func.max(CardHome.rank)).filter_by(name=name).scalar() or 0
    home = CardHome.query.filter_by(name=name, deck_id=deck_id).first()
    if home is None:
        home = CardHome(name=name, deck_id=deck_id)
        db.session.add(home)
    home.rank = top + 1
    db.session.commit()
    return True
