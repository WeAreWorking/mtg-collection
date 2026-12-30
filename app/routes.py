from datetime import datetime
from functools import wraps

from flask import Blueprint, jsonify, render_template, request, redirect, url_for
from sqlalchemy import or_, text
from sqlalchemy.exc import OperationalError

from . import db
from . import deck_edit
from . import edhrec as edhrec_client
from . import importer
from . import pricing
from . import scryfall as scryfall_client
from . import sharing
from .card_search import can_be_commander, matched_text, text_terms
from .deck_edit import (COPIES_SQL, WUBRG, DeckEditError, color_identity_legal, deck_view, first_known,
                        get_commander_identity, is_commander_deck, is_land, owned_allows_many, parse_color_identity,
                        printing_uses, printings_of)
from .models import Card, Deck, DeckCard, Favourite

main = Blueprint('main', __name__)


@main.app_errorhandler(OperationalError)
def _handle_missing_tables(err):
    """Recreate tables if data/collection.db was deleted while the app was running."""
    db.session.rollback()
    if 'no such table' in str(err).lower():
        db.create_all()
        return jsonify({'error': 'The database was re-created. Reload the page.'}), 503
    raise err


@main.app_errorhandler(scryfall_client.ScryfallUnavailable)
def _handle_scryfall_down(err):
    """Scryfall is down or rate-limiting us: discard the request's changes and say so."""
    db.session.rollback()
    return jsonify({'error': f'{err} Nothing was changed.'}), 503


def _int_arg(name, default, minimum=None, maximum=None):
    """Integer query parameter with a default for missing/invalid values, clamped to a range."""
    try:
        value = int(request.args.get(name, default))
    except (TypeError, ValueError):
        value = default
    if minimum is not None:
        value = max(minimum, value)
    if maximum is not None:
        value = min(maximum, value)
    return value


def _str_field(data, key):
    """String field from a JSON body, stripped; '' when missing, null or not text."""
    value = data.get(key) if isinstance(data, dict) else None
    return value.strip() if isinstance(value, str) else ''


def _flag_arg(name):
    """True when the query parameter is switched on."""
    return request.args.get(name, '').strip().lower() in ('1', 'true', 'yes')


def _to_int(value, default=None):
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


# ── Page routes ───────────────────────────────────────────────────────────────

@main.route('/')
def index():
    return redirect(url_for('main.collection'))


@main.route('/collection')
def collection():
    return render_template('collection.html')


@main.route('/import')
def import_page():
    return render_template('import_page.html')


@main.route('/decks')
def decks_page():
    return render_template('decks.html')


@main.route('/sorting')
@main.route('/build')
def sorting_builder_page():
    return render_template('sorting.html')


# ── Collection API ────────────────────────────────────────────────────────────

@main.route('/api/collection')
def api_collection():
    """Search the collection, one entry per card name.

    Query params:
        q         substring of name, type line or oracle text
        color     comma-separated colour-identity letters the card must include
                  (e.g. "W,U"); "C" means colourless
        set_code  exact set code, e.g. "MH3"
        rarity    common | uncommon | rare | mythic
        foil      true | false
        storage   storage-location substring
        in_deck   shared (in 2+ decks) | unassigned (in no deck) | favourites |
                  deck:<id> | storage:<exact location>
        sort      name | price | quantity | cmc | rarity | added_at (default name)
        order     asc | desc (default asc)
        page      1-based page (default 1)
        per_page  default 60, max 1000

    Rows sharing a name are merged: ``quantity`` is the total, ``printings``
    lists every row, and the display row prefers a foil copy with an image.
    """
    q = request.args.get('q', '').strip()
    color = request.args.get('color', '').strip()
    set_code = request.args.get('set_code', '').strip().upper()
    rarity = request.args.get('rarity', '').strip().lower()
    foil = request.args.get('foil', '').strip().lower()
    storage = request.args.get('storage', '').strip()
    sort_by = request.args.get('sort', 'name')
    order = 'desc' if request.args.get('order', 'asc').lower() == 'desc' else 'asc'
    page = _int_arg('page', 1, minimum=1)
    per_page = _int_arg('per_page', 60, minimum=1, maximum=1000)
    in_deck = request.args.get('in_deck', '').strip()

    query = Card.query
    if q:
        like = f'%{q}%'
        query = query.filter(or_(Card.name.ilike(like), Card.type_line.ilike(like), Card.oracle_text.ilike(like)))
    for c in (part.strip().upper() for part in color.split(',') if part.strip()):
        if c == 'C':
            query = query.filter(or_(Card.color_identity.is_(None), Card.color_identity == ''))
        elif c in WUBRG:
            query = query.filter(Card.color_identity.contains(c))
    if set_code:
        query = query.filter(Card.set_code == set_code)
    if rarity:
        query = query.filter(Card.rarity == rarity)
    if foil == 'true':
        query = query.filter(Card.foil.is_(True))
    elif foil == 'false':
        query = query.filter(Card.foil.is_(False))
    if storage:
        query = query.filter(Card.storage_location.ilike(f'%{storage}%'))

    if in_deck == 'shared':
        shared_names = (
            db.select(DeckCard.name)
            .group_by(DeckCard.name)
            .having(db.func.count(db.func.distinct(DeckCard.deck_id)) >= 2)
        )
        query = query.filter(Card.name.in_(shared_names))
    elif in_deck == 'unassigned':
        query = query.filter(~Card.name.in_(db.select(DeckCard.name).distinct()))
    elif in_deck == 'favourites':
        query = query.filter(Card.name.in_(db.select(Favourite.name)))
    elif in_deck.startswith('storage:'):
        query = query.filter(Card.storage_location == in_deck.split(':', 1)[1])
    elif in_deck.startswith('deck:') or in_deck.isdigit():
        deck_id = _to_int(in_deck.split(':', 1)[-1])
        if deck_id is not None:
            query = query.filter(Card.name.in_(db.select(DeckCard.name).where(DeckCard.deck_id == deck_id)))

    # Group printings by name
    grouped = {}
    for c in query.all():
        grouped.setdefault(c.name, []).append(c)

    rate = pricing.get_usd_to_cad_rate()
    rarity_rank = {'common': 1, 'uncommon': 2, 'rare': 3, 'mythic': 4}
    groups = []
    for name, copies in grouped.items():
        primary = (next((c for c in copies if c.foil and c.image_uri), None)
                   or next((c for c in copies if c.image_uri), copies[0]))
        groups.append({
            'name': name,
            'primary': primary,
            'copies': copies,
            'quantity': sum(c.quantity or 0 for c in copies),
            'added_at': max((c.added_at for c in copies if c.added_at), default=None),
        })

    sort_keys = {
        'name': lambda g: g['name'].lower(),
        'price': lambda g: pricing.active_usd_price(g['primary']) or 0.0,
        'quantity': lambda g: g['quantity'],
        'cmc': lambda g: g['primary'].cmc or 0.0,
        'rarity': lambda g: rarity_rank.get((g['primary'].rarity or '').lower(), 0),
        'added_at': lambda g: g['added_at'] or datetime.min,
    }
    groups.sort(key=sort_keys.get(sort_by, sort_keys['name']), reverse=(order == 'desc'))

    total_unique = len(groups)
    total_quantity = sum(g['quantity'] for g in groups)
    page_groups = groups[(page - 1) * per_page: page * per_page]

    # Deck memberships for the cards on this page (one query)
    deck_map = {}
    names = [g['name'] for g in page_groups]
    if names:
        rows = (
            db.session.query(DeckCard.name, DeckCard.deck_id, DeckCard.is_commander, Deck.name)
            .join(Deck, Deck.id == DeckCard.deck_id)
            .filter(DeckCard.name.in_(names))
            .all()
        )
        for card_name, deck_id, is_cmd, deck_name in rows:
            deck_map.setdefault(card_name, []).append({'id': deck_id, 'name': deck_name, 'is_commander': is_cmd})

    cards = []
    for g in page_groups:
        copies = g['copies']
        cd = g['primary'].to_dict(rate)
        storage_locs = list(dict.fromkeys(c.storage_location for c in copies if c.storage_location))
        cd.update({
            'quantity': g['quantity'],
            'foil': any(c.foil for c in copies),
            'printings_count': len(copies),
            'printings': [{
                'id': c.id,
                'scryfall_id': c.scryfall_id,
                'set_code': c.set_code,
                'set_name': c.set_name,
                'collector_number': c.collector_number,
                'quantity': c.quantity,
                'foil': c.foil,
                'storage_location': c.storage_location or '',
                'price_usd': pricing.active_usd_price(c),
                'image_uri': c.image_uri,
            } for c in copies],
            'sets': list(dict.fromkeys(c.set_code for c in copies if c.set_code)),
            'storage_locations': storage_locs,
            'storage_location': ', '.join(storage_locs),
            'decks': deck_map.get(g['name'], []),
        })
        cards.append(cd)

    return jsonify({
        'total': total_unique,
        'total_unique': total_unique,
        'total_quantity': total_quantity,
        'page': page,
        'per_page': per_page,
        'pages': max(1, (total_unique + per_page - 1) // per_page),
        'cards': cards,
    })


@main.route('/api/collection/<int:card_id>', methods=['GET'])
def api_card_get(card_id):
    card = Card.query.get_or_404(card_id)
    return jsonify(card.to_dict())


@main.route('/api/collection/<int:card_id>', methods=['PUT'])
def api_card_edit(card_id):
    """Edit one printing row: quantity (≥ 1), foil, storage_location, purchase_price."""
    card = Card.query.get_or_404(card_id)
    data = request.get_json() or {}

    if 'quantity' in data:
        qty = _to_int(data['quantity'])
        if qty is None or qty < 1:
            return jsonify({'error': 'Quantity must be a whole number of at least 1 (delete the printing to remove it).'}), 400
        card.quantity = qty
    if 'foil' in data:
        card.foil = bool(data['foil'])
    if 'storage_location' in data:
        card.storage_location = (str(data['storage_location'] or '').strip() or None)
    if 'purchase_price' in data:
        try:
            card.purchase_price = float(data['purchase_price']) if data['purchase_price'] not in (None, '') else None
        except (TypeError, ValueError):
            return jsonify({'error': 'purchase_price must be a number'}), 400

    db.session.commit()
    return jsonify(card.to_dict())


@main.route('/api/collection/<int:card_id>', methods=['DELETE'])
def api_card_delete(card_id):
    """Delete one printing row.

    If no copies of the name remain, the card is also removed from every deck
    (decks may only contain owned cards). Removing a card from a deck never
    changes the collection.
    """
    card = Card.query.get_or_404(card_id)
    card_name = card.name
    db.session.delete(card)
    db.session.flush()

    remaining = Card.query.filter_by(name=card_name).count()
    removed_from_decks = 0
    if remaining == 0:
        removed_from_decks = (
            DeckCard.query.filter_by(name=card_name).delete(synchronize_session=False)
        )

    db.session.commit()
    return jsonify({
        'success': True,
        'removed_from_decks': removed_from_decks,
    })


def _bulk_delete_cards(data):
    """Remove copies from many printing rows; see :func:`api_card_bulk_delete`."""
    items = data.get('items') if isinstance(data, dict) else None
    if not isinstance(items, list):
        ids = data.get('ids') if isinstance(data, dict) else None
        items = [{'printing_id': i} for i in ids] if isinstance(ids, list) else []

    removed_copies = 0
    removed_printings = 0
    updated_printings = 0
    touched_names = set()
    details = []
    skipped = []

    for item in items:
        if not isinstance(item, dict):
            item = {'printing_id': item}
        card = db.session.get(Card, _to_int(item.get('printing_id'), -1))
        if card is None:
            skipped.append(item.get('printing_id'))
            continue

        owned = card.quantity or 0
        want = _to_int(item.get('quantity'))
        remove_qty = owned if want is None else max(0, min(want, owned))
        touched_names.add(card.name)

        if remove_qty >= owned:
            db.session.delete(card)
            removed_printings += 1
            details.append({'name': card.name, 'printing_id': card.id, 'removed': owned, 'action': 'deleted'})
        elif remove_qty > 0:
            card.quantity = owned - remove_qty
            updated_printings += 1
            details.append({'name': card.name, 'printing_id': card.id, 'removed': remove_qty,
                            'remaining': card.quantity, 'action': 'decremented'})
        removed_copies += min(remove_qty, owned)

    db.session.flush()
    names_gone = []
    if touched_names:
        still_owned = {n for (n,) in db.session.query(Card.name).filter(Card.name.in_(touched_names)).distinct()}
        names_gone = sorted(touched_names - still_owned)
    removed_from_decks = 0
    if names_gone:
        removed_from_decks = DeckCard.query.filter(DeckCard.name.in_(names_gone)).delete(synchronize_session=False)

    db.session.commit()
    return {
        'success': True,
        'removed_copies': removed_copies,
        'removed_printings': removed_printings,
        'updated_printings': updated_printings,
        'removed_from_decks': removed_from_decks,
        'names_gone': names_gone,
        'skipped': skipped,
        'details': details,
    }


@main.route('/api/collection/bulk-delete', methods=['POST'])
def api_card_bulk_delete():
    """Remove copies from many printings at once.

    Body: ``{"items": [{"printing_id": 12, "quantity": 2}, ...]}`` or
    ``{"ids": [12, 13]}``. ``quantity`` is how many copies to remove from that
    row (default: all). Names with no copies left are removed from decks too.
    """
    return jsonify(_bulk_delete_cards(request.get_json(silent=True) or {}))


def _printing_key(card):
    """Rows with the same key are the same physical stack and can be merged."""
    ident = card.scryfall_id or f'{card.name}|{card.set_code}|{card.collector_number}'
    return (ident, bool(card.foil), card.storage_location or None)


@main.route('/api/collection/bulk-edit', methods=['POST'])
def api_card_bulk_edit():
    """Change storage location or finish on many printing rows.

    Body: ``{"ids": [12, 13], "storage_location"?: "Box 2", "foil"?: true}``. Only the fields present are changed; an empty
    ``storage_location`` clears it. A row that ends up identical to another row
    (same printing, finish and location) is merged into it.
    """
    data = request.get_json(silent=True) or {}
    ids = data.get('ids')
    if not isinstance(ids, list) or not ids:
        return jsonify({'error': 'ids must be a non-empty list of printing ids'}), 400

    changes = {}
    if 'storage_location' in data:
        changes['storage_location'] = (str(data['storage_location'] or '').strip()[:200] or None)
    if 'foil' in data:
        if not isinstance(data['foil'], bool):
            return jsonify({'error': 'foil must be true or false'}), 400
        changes['foil'] = data['foil']
    if not changes:
        return jsonify({'error': 'Nothing to change: send storage_location or foil'}), 400

    wanted = {i for i in (_to_int(x) for x in ids) if i is not None}
    cards = Card.query.filter(Card.id.in_(wanted)).order_by(Card.id).all() if wanted else []
    copies = 0
    for card in cards:
        for field, value in changes.items():
            setattr(card, field, value)
        copies += card.quantity or 0
    db.session.flush()

    # Merge rows that are now identical, into the oldest row of each stack
    names = {c.name for c in cards}
    candidates = Card.query.filter(Card.name.in_(names)).order_by(Card.id).all() if names else []
    keep = {}
    merged = 0
    for card in candidates:
        key = _printing_key(card)
        if key in keep:
            keep[key].quantity = (keep[key].quantity or 0) + (card.quantity or 0)
            if keep[key].purchase_price is None:
                keep[key].purchase_price = card.purchase_price
            db.session.delete(card)
            merged += 1
        else:
            keep[key] = card

    db.session.commit()
    return jsonify({
        'success': True,
        'updated': len(cards),
        'copies': copies,
        'merged': merged,
        'skipped': sorted(wanted - {c.id for c in cards}),
    })


@main.route('/api/collection/storage-locations')
def api_storage_locations():
    """Distinct storage locations, for the collection filter dropdown."""
    rows = (
        db.session.query(Card.storage_location)
        .filter(Card.storage_location != None, Card.storage_location != '')
        .distinct()
        .order_by(Card.storage_location)
        .all()
    )
    return jsonify([r[0] for r in rows])


# ── Scryfall proxy ────────────────────────────────────────────────────────────

@main.route('/api/scryfall/card/<scryfall_id>')
def api_scryfall_card(scryfall_id):
    """Full Scryfall card object by ID (cached per process), for the card modal."""
    # One attempt only: the card window falls back to cached data
    card = scryfall_client.get_card_by_id(scryfall_id, attempts=1)
    if card is None:
        return jsonify({'error': 'Card not found'}), 404
    return jsonify(card)


# ── Import API ────────────────────────────────────────────────────────────────

@main.route('/api/import/collection', methods=['POST'])
def api_import_collection():
    """Import a card list or CSV: ``{text, storage?, mode?, preview?}``.

    ``preview: true`` looks everything up and returns the counts without
    saving. ``mode`` is ``add`` (default) or ``missing`` (only copies not
    owned yet); see :func:`app.importer.import_collection`.
    """
    data = request.get_json(silent=True) or {}
    text = _str_field(data, 'text')
    if not text:
        return jsonify({'error': 'No card list provided'}), 400
    mode = _str_field(data, 'mode') or 'add'
    if mode not in ('add', 'missing'):
        return jsonify({'error': 'mode must be "add" or "missing"'}), 400

    result = importer.import_collection(
        text=text,
        default_storage=_str_field(data, 'storage'),
        mode=mode,
        preview=data.get('preview') is True,
    )
    return jsonify(result)


@main.route('/api/import/deck', methods=['POST'])
def api_import_deck():
    """Import a deck: ``{text (list or Archidekt URL), name, format, description, add_to_collection, storage}``."""
    data = request.get_json(silent=True) or {}
    text = _str_field(data, 'text')
    name = _str_field(data, 'name')
    if not text:
        return jsonify({'error': 'No decklist or URL provided'}), 400
    if not name and 'archidekt.com' not in text:
        return jsonify({'error': 'Deck name is required'}), 400

    result = importer.import_deck(
        text=text,
        deck_name=name,
        deck_format=_str_field(data, 'format') or 'Commander',
        description=_str_field(data, 'description'),
        add_to_collection=bool(data.get('add_to_collection', True)),
        collection_storage=_str_field(data, 'storage'),
    )
    if result.get('deck_id') is None:
        # Nothing was created (unreachable Archidekt deck, no card lines…)
        return jsonify({**result, 'error': '; '.join(result.get('errors') or []) or 'Deck could not be imported.'}), 400
    return jsonify(result)


# ── SORTING API ───────────────────────────────────────────────────────────────

@main.route('/api/sorting/shared')
def api_sorting_shared():
    """Cards that appear in 2 or more decks (the SORTING Pool)."""
    shared = (
        db.session.query(DeckCard.name, db.func.count(db.func.distinct(DeckCard.deck_id)))
        .group_by(DeckCard.name)
        .having(db.func.count(db.func.distinct(DeckCard.deck_id)) >= 2)
        .all()
    )
    if not shared:
        return jsonify([])
    names = [name for name, _ in shared]

    decks_by_name = {}
    rows = (
        db.session.query(DeckCard.name, DeckCard.deck_id, DeckCard.is_commander, Deck.name)
        .join(Deck, Deck.id == DeckCard.deck_id)
        .filter(DeckCard.name.in_(names))
        .all()
    )
    for card_name, deck_id, is_cmd, deck_name in rows:
        decks_by_name.setdefault(card_name, []).append({'id': deck_id, 'name': deck_name, 'is_commander': is_cmd})

    owned = {}
    for c in Card.query.filter(Card.name.in_(names)).order_by(Card.id).all():
        owned.setdefault(c.name, c)

    rate = pricing.get_usd_to_cad_rate()
    return jsonify([{
        'name': name,
        'deck_count': count,
        'decks': decks_by_name.get(name, []),
        'card': owned[name].to_dict(rate) if name in owned else None,
    } for name, count in shared])


# ── Decks API ─────────────────────────────────────────────────────────────────

@main.route('/api/decks')
def api_decks():
    """All decks, newest first, with size checks."""
    decks = Deck.query.order_by(Deck.created_at.desc()).all()
    return jsonify([d.to_dict() for d in decks])


@main.route('/api/decks', methods=['POST'])
def api_deck_create():
    """Create an empty deck: ``{name, format?, description?}`` (format defaults to Commander)."""
    data = request.get_json() or {}
    name = (data.get('name') or '').strip()
    if not name:
        return jsonify({'error': 'Deck name is required'}), 400
    fmt_raw = data.get('format')
    fmt = fmt_raw.strip() if isinstance(fmt_raw, str) else (str(fmt_raw).strip() if fmt_raw is not None else '')
    deck_format = fmt if fmt and not fmt.isdigit() else 'Commander'
    description = data.get('description') or ''
    deck = Deck(name=name, format=deck_format, description=description)
    db.session.add(deck)
    db.session.commit()
    return jsonify(deck.to_dict()), 201


@main.route('/api/decks/<int:deck_id>')
def api_deck_detail(deck_id):
    """Deck summary plus every DeckCard with its owned printings."""
    deck = Deck.query.get_or_404(deck_id)
    return jsonify({**deck.to_dict(), 'cards': deck_view(deck)})


@main.route('/api/decks/<int:deck_id>', methods=['DELETE'])
def api_deck_delete(deck_id):
    """Delete a deck and its slots (collection cards are untouched)."""
    deck = Deck.query.get_or_404(deck_id)
    db.session.delete(deck)
    db.session.commit()
    return jsonify({'success': True})


@main.route('/api/favourites')
def api_favourites():
    """Names of the favourite cards, including any you no longer own."""
    return jsonify([f.name for f in Favourite.query.order_by(Favourite.name)])


@main.route('/api/favourites', methods=['POST'])
def api_favourites_edit():
    """Mark or unmark a card you own: ``{name, favourite: true | false}``."""
    data = request.get_json(silent=True)
    name = _str_field(data, 'name')
    favourite = data.get('favourite') if isinstance(data, dict) else None
    if not name or not isinstance(favourite, bool):
        return jsonify({'error': 'A card name and favourite (true or false) are required.'}), 400
    if not favourite:
        Favourite.query.filter_by(name=name).delete()
    elif not Card.query.filter_by(name=name).first():
        return jsonify({'error': f'"{name}" is not in your collection.'}), 400
    else:
        db.session.merge(Favourite(name=name))
    db.session.commit()
    return jsonify({'name': name, 'favourite': favourite})


@main.route('/api/decks/order')
def api_deck_order():
    """Decks in the reuse order, see ``deck_edit.decks_in_order``."""
    return jsonify([{'id': d.id, 'name': d.name} for d in deck_edit.decks_in_order()])


@main.route('/api/decks/order', methods=['PUT'])
def api_deck_order_edit():
    """Save the reuse order: ``{ids}`` with every deck once."""
    try:
        deck_edit.set_deck_order(_json_body().get('ids'))
    except DeckEditError as e:
        db.session.rollback()
        return jsonify({'error': str(e), 'code': e.code}), e.status
    db.session.commit()
    return api_deck_order()


@main.route('/api/sharing')
def api_sharing():
    """Printings that more decks use than I own copies of, with the decks holding the real ones."""
    return jsonify(sharing.needs_sharing())


@main.route('/api/sharing/home', methods=['POST'])
def api_sharing_home():
    """Move a real copy to another deck that uses the printing. Returns the new list.

    ``{name, scryfall_id, foil, deck_id}``, as in the list.
    """
    data = request.get_json(silent=True)
    name = _str_field(data, 'name')
    deck_id = data.get('deck_id') if isinstance(data, dict) else None
    scryfall_id = _str_field(data, 'scryfall_id')
    foil = isinstance(data, dict) and data.get('foil') is True
    if not name or type(deck_id) is not int or not sharing.move_home(name, scryfall_id or '', foil, deck_id):
        return jsonify({'error': 'That deck no longer uses this printing. Reload the page.'}), 400
    return jsonify(sharing.needs_sharing())


@main.route('/api/decks/<int:deck_id>', methods=['PUT'])
def api_deck_edit(deck_id):
    """Update deck name, format, or description."""
    deck = Deck.query.get_or_404(deck_id)
    data = request.get_json() or {}

    if 'name' in data:
        name = str(data['name'] or '').strip()
        if not name:
            return jsonify({'error': 'Deck name cannot be empty'}), 400
        deck.name = name

    if 'format' in data:
        _fmt = (data['format'] or '').strip() if isinstance(data['format'], str) else str(data['format']).strip()
        deck.format = _fmt if _fmt and not _fmt.isdigit() else 'Commander'

    if 'description' in data:
        deck.description = data['description']

    db.session.commit()
    return jsonify(deck.to_dict())


def _deck_edit_route(view):
    """Run a deck edit as one transaction; a refused edit changes nothing and answers in JSON.

    The view gets the Deck, and the DeckCard if the URL names one. For a DeckCard
    the body may hold ``expect``, the row as the page shows it.
    """
    @wraps(view)
    def wrapper(deck_id, card_id=None):
        try:
            # Lock before reading, so two edits at the same moment can't both use the same copy
            db.session.execute(text('BEGIN IMMEDIATE'))
            args = [db.session.get(Deck, deck_id)]
            if args[0] is None:
                raise DeckEditError('That deck no longer exists.', 'not_found', 404)
            if card_id is not None:
                args.append(DeckCard.query.filter_by(id=card_id, deck_id=deck_id).first())
                if args[1] is None:
                    raise DeckEditError('That card is no longer in the deck.', 'not_found', 404)
                data = _json_body()
                if 'expect' in data:
                    deck_edit.check_expected(args[1], data['expect'])
            response = view(*args)
            db.session.commit()
            return response
        except DeckEditError as err:
            db.session.rollback()
            return jsonify({'error': err.message, 'code': err.code, **err.details}), err.status
        except (OverflowError, UnicodeEncodeError):
            # Numbers and text that Python accepts but the database can't hold
            db.session.rollback()
            return jsonify({'error': 'That number or text is not valid.', 'code': 'bad_value'}), 400
        except OperationalError as err:
            if 'locked' not in str(err.orig).lower():
                raise
            db.session.rollback()
            return jsonify({'error': 'The collection is busy. Try again in a few seconds.', 'code': 'busy'}), 503
    return wrapper


def _json_body():
    """The JSON object in the request; {} when it is missing or something else."""
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def _collection_row(data):
    """The Card named by ``collection_card_id``."""
    card_id = _to_int(data.get('collection_card_id'))
    card = db.session.get(Card, card_id) if card_id is not None else None
    if card is None:
        raise DeckEditError('That card is not in your collection.', 'unknown_card')
    return card


def _count_field(data):
    """``count`` from the body, default 1. Numbers that aren't whole are refused, not rounded."""
    value = data.get('count', 1)
    count = None if isinstance(value, (bool, float)) else _to_int(value)
    if count is None:
        raise DeckEditError('Count must be a whole number.', 'count')
    return count


@main.route('/api/decks/<int:deck_id>/cards', methods=['POST'])
@_deck_edit_route
def api_deck_card_add(deck):
    """Add an owned card to a deck.

    Body: ``{name, quantity?, is_commander?, is_sideboard?, collection_card_id?}``.
    ``collection_card_id`` pins the printing and finish. Cards not in the
    collection are rejected, and Commander decks also check the colour identity
    and allow one copy of most cards. Copies join the row of the same printing.
    ``fill`` spreads them over several printings: "chosen" starts with the pinned
    one, "shared" with those other decks use.
    """
    data = _json_body()
    name = _str_field(data, 'name')

    # A pinned printing takes precedence over the name
    card = None
    printing_id = _to_int(data.get('collection_card_id') or data.get('printing_id'))
    if printing_id is not None:
        card = db.session.get(Card, printing_id)
    pinned = card is not None
    if card is None and name:
        card = Card.query.filter_by(name=name).order_by(Card.id).first()
    if card is None:
        if not name:
            raise DeckEditError('Card name required', 'unknown_card')
        raise DeckEditError(f'"{name}" is not in your collection. Decks can only use cards you own.', 'unknown_card')

    is_cmd = bool(data.get('is_commander', False))
    is_sb = bool(data.get('is_sideboard', False)) and not is_cmd
    qty = _to_int(data.get('quantity'), 1)
    row, change, created = deck_edit.add_card(deck, card, qty, is_cmd, is_sb, pinned, data.get('fill'))
    return jsonify({**row.to_dict(), 'change': change}), 201 if created else 200


@main.route('/api/decks/<int:deck_id>/cards/<int:card_id>', methods=['PUT'])
@_deck_edit_route
def api_deck_card_edit(deck, dc):
    """Change a deck card's quantity (0 removes it), section or printing.

    Body: ``{quantity?, is_commander?, is_sideboard?, collection_card_id?, count?}``.
    ``collection_card_id`` is another owned printing of the same card, given to
    ``count`` copies (default 1). Moving a card into the mainboard of a
    Commander deck is rejected if it is outside the colour identity of the
    remaining commanders.
    """
    data = _json_body()
    quantity = None
    if 'quantity' in data:
        quantity = _to_int(data['quantity'])
        if quantity is None:
            raise DeckEditError('Quantity must be a whole number', 'quantity')

    # Target section after this edit (commander takes precedence over sideboard)
    is_cmd = bool(data.get('is_commander', dc.is_commander))
    is_sb = bool(data.get('is_sideboard', dc.is_sideboard)) and not is_cmd

    card, count = None, 1
    if 'collection_card_id' in data:
        card, count = _collection_row(data), _count_field(data)

    card_id = dc.id
    row, change, merged = deck_edit.edit_card(deck, dc, quantity, is_cmd, is_sb, card, count)
    if row is None:
        return jsonify({'deleted': True, 'change': change})
    result = {**row.to_dict(), 'change': change}
    if merged:
        result['merged_from'] = card_id
    return jsonify(result)


@main.route('/api/decks/<int:deck_id>/cards/<int:card_id>', methods=['DELETE'])
@_deck_edit_route
def api_deck_card_delete(deck, dc):
    """Remove a card from a deck (the collection is unchanged)."""
    _, change, _ = deck_edit.edit_card(deck, dc, 0, dc.is_commander, dc.is_sideboard)
    return jsonify({'success': True, 'change': change})


@main.route('/api/decks/<int:deck_id>/cards/<int:card_id>/swap', methods=['POST'])
@_deck_edit_route
def api_deck_card_swap(deck, dc):
    """Replace copies of a deck card with an owned card, in the same section.

    Body: ``{collection_card_id, count?, fill?}`` (count defaults to 1, ``fill`` as for adding).
    """
    data = _json_body()
    row, change = deck_edit.swap_card(deck, dc, _collection_row(data), _count_field(data), data.get('fill'))
    return jsonify({**row.to_dict(), 'change': change})


@main.route('/api/decks/<int:deck_id>/undo', methods=['POST'])
@_deck_edit_route
def api_deck_undo(deck):
    """Undo a change. Body: ``{deltas}``, as the change's own response returned them."""
    return jsonify({'success': True, 'change': deck_edit.undo(deck, _json_body().get('deltas'))})


@main.route('/api/decks/<int:deck_id>/recommendations')
def api_deck_recommendations(deck_id):
    """EDHREC-ranked recommendations drawn only from cards you own.

    Looks up the deck's commander(s) on EDHREC, keeps the cards that are in
    your collection, colour-legal and not already in this deck, and sorts
    them by ``sort``:

    - ``top`` (default): EDHREC inclusion % — share of this commander's decks
      that run the card ("Top Cards"), ties broken by synergy
    - ``synergy``: EDHREC synergy score (how much more often the card shows up
      with this commander than in other decks of its colours)
    - ``decks``: raw number of EDHREC decks running it
    - ``name``: alphabetical

    ``category=<header>`` narrows to one EDHREC list (e.g. "High Synergy
    Cards", "Creatures"); ``refresh=1`` bypasses the 7-day cache.
    ``lands_first=1`` lists lands before the rest, each group still in the
    chosen sort; ``rank`` is the same either way. ``allows_many`` tells
    whether a Commander deck may hold several of the card.
    """
    deck = Deck.query.get_or_404(deck_id)
    sort = (request.args.get('sort') or 'top').strip().lower()
    category = (request.args.get('category') or '').strip()
    force = _flag_arg('refresh')

    base = {
        'deck_id': deck.id,
        'commanders': [],
        'sort': sort,
        'category': category,
        'categories': [],
        'cards': [],
        'edhrec_total': 0,
        'owned_matches': 0,
        'source_url': None,
        'fetched_at': None,
        'stale': False,
        'error': None,
    }

    if not is_commander_deck(deck):
        base['error'] = 'EDHREC recommendations are only available for Commander decks.'
        return jsonify(base)

    commanders = DeckCard.query.filter_by(deck_id=deck.id, is_commander=True).order_by(DeckCard.id).all()
    commander_names = [c.name for c in commanders]
    base['commanders'] = commander_names
    if not commander_names:
        base['error'] = 'Set a commander (👑) to get EDHREC recommendations.'
        return jsonify(base)

    rec = edhrec_client.get_recommendations(commander_names, force_refresh=force)
    base.update({
        'source_url': rec['source_url'],
        'fetched_at': rec['fetched_at'],
        'stale': rec['stale'],
        'error': rec['error'],
        'edhrec_total': len(rec['cards']),
    })
    if not rec['cards']:
        return jsonify(base)

    # Cards already in this deck (any slot) are not recommended again
    in_deck = {edhrec_client.name_key(dc.name) for dc in deck.cards.all()}
    commander_identity = get_commander_identity(deck)

    # Index the whole collection by normalised name → printing rows
    owned = {}
    for c in Card.query.order_by(Card.name, Card.id).all():
        owned.setdefault(edhrec_client.name_key(c.name), []).append(c)

    # How many of your other decks already run each card (SORTING pool hint)
    other_deck_counts = {}
    rows = (
        db.session.query(DeckCard.name, db.func.count(DeckCard.deck_id.distinct()))
        .filter(DeckCard.deck_id != deck.id)
        .group_by(DeckCard.name)
        .all()
    )
    for name, cnt in rows:
        key = edhrec_client.name_key(name)
        other_deck_counts[key] = other_deck_counts.get(key, 0) + cnt

    names = {copies[0].name for entry in rec['cards'] if (copies := owned.get(edhrec_client.name_key(entry['name'])))}
    uses = printing_uses(names)
    category_counts = {}
    results = []
    for entry in rec['cards']:
        key = edhrec_client.name_key(entry['name'])
        if key in in_deck:
            continue
        copies = owned.get(key)
        if not copies:
            continue
        primary = next((c for c in copies if c.foil and c.image_uri), None) \
            or next((c for c in copies if c.image_uri), copies[0])
        identity = parse_color_identity(primary.color_identity) if primary.color_identity else set()
        if not color_identity_legal(identity, commander_identity):
            continue

        for header in entry.get('lists') or []:
            category_counts[header] = category_counts.get(header, 0) + 1
        if category and category not in (entry.get('lists') or []):
            continue

        type_line = first_known(copies, 'type_line')
        printings = printings_of(copies, uses)
        results.append({
            'name': primary.name,
            'edhrec_name': entry['name'],
            'inclusion': entry.get('inclusion') or 0.0,
            'synergy': entry.get('synergy'),
            'num_decks': entry.get('num_decks') or 0,
            'potential_decks': entry.get('potential_decks') or 0,
            'lists': entry.get('lists') or [],
            'edhrec_url': entry.get('edhrec_url'),
            'image_uri': primary.image_uri,
            'mana_cost': primary.mana_cost,
            'type_line': type_line,
            'cmc': primary.cmc,
            'color_identity': primary.color_identity.split(',') if primary.color_identity else [],
            'total_owned': sum(c.quantity or 0 for c in copies),
            'allows_many': owned_allows_many(type_line, copies),
            'in_other_decks': other_deck_counts.get(key, 0),
            'printings_count': len(printings),
            'printings': printings,
        })

    def _syn(r):
        return r['synergy'] if r['synergy'] is not None else -1.0

    if sort == 'synergy':
        results.sort(key=lambda r: (-_syn(r), -r['inclusion'], r['name']))
    elif sort == 'decks':
        results.sort(key=lambda r: (-r['num_decks'], -r['inclusion'], r['name']))
    elif sort == 'name':
        results.sort(key=lambda r: r['name'].lower())
    else:
        base['sort'] = 'top'
        results.sort(key=lambda r: (-r['inclusion'], -_syn(r), r['name']))

    if _flag_arg('lands_first'):
        results.sort(key=lambda r: not is_land(r['type_line']))   # stable: keeps the sort within each group

    # "Top cards" rank is always by inclusion, whatever the display sort
    by_inclusion = sorted(results, key=lambda r: (-r['inclusion'], -_syn(r), r['name']))
    rank = {r['name']: i + 1 for i, r in enumerate(by_inclusion)}
    for r in results:
        r['rank'] = rank[r['name']]

    base['cards'] = results
    base['owned_matches'] = len(results)
    base['categories'] = [{'name': k, 'count': v} for k, v in category_counts.items()]
    return jsonify(base)


@main.route('/api/collection/search')
def api_collection_search():
    """Owned cards for the deck builder, one entry per name with its ``printings``.

    ``q`` matches name or type line. With ``text=1`` it matches the card text
    instead: every word or "quoted phrase" must be in it, and ``matched_text``
    holds the lines to show. ``colors`` (e.g. "G,U") returns cards with all
    those colours in their identity, ``exact=1`` only with no others; "C" means
    colourless. ``commander=1`` returns cards that can be a commander, if
    ``deck_id`` is a Commander deck. With ``deck_id`` an empty ``q`` browses
    the collection, and in a Commander deck with a commander set only cards
    within its colour identity are returned (``all=1`` disables this).
    ``favourites=1`` returns only favourites. Returns names in name order, at
    most 60 unless they are favourites or commanders; ``lands_first=1`` puts lands before
    the rest.

    Each entry also has ``allows_many`` (a Commander deck may hold several),
    ``in_deck`` (copies in any section of ``deck_id``, else 0) and
    ``in_other_decks`` (number of other decks using the card; all decks
    without a ``deck_id``).
    """
    q = request.args.get('q', '').strip()
    deck_id = request.args.get('deck_id', '').strip()
    show_all = _flag_arg('all')
    favourites = _flag_arg('favourites')
    terms = text_terms(q) if _flag_arg('text') else []
    colors = {c.strip().upper() for c in request.args.get('colors', '').split(',')} & {*WUBRG, 'C'}
    target_deck = None
    if deck_id and deck_id.isdigit():
        target_deck = db.session.get(Deck, int(deck_id))
    else:
        deck_id = ''

    if not q and not deck_id:
        return jsonify([])

    commanders_only = target_deck is not None and _flag_arg('commander') and is_commander_deck(target_deck)
    commander_identity = None
    if target_deck is not None and not show_all and is_commander_deck(target_deck):
        commander_identity = get_commander_identity(target_deck)

    query = Card.query
    if favourites:
        query = query.filter(Card.name.in_(db.select(Favourite.name)))
    if _flag_arg('text'):
        for term in terms:
            query = query.filter(Card.oracle_text.icontains(term, autoescape=True))
    elif q:
        like = f'%{q}%'
        query = query.filter(or_(Card.name.ilike(like), Card.type_line.ilike(like)))
    if 'C' in colors:
        query = query.filter(or_(Card.color_identity.is_(None), Card.color_identity == ''))
    elif colors:
        for c in WUBRG:
            if c in colors:
                query = query.filter(Card.color_identity.contains(c))
            elif _flag_arg('exact'):
                query = query.filter(~Card.color_identity.contains(c))
    if commander_identity is not None:
        # Exclude any card whose identity contains a colour outside the commander's
        for c in set(WUBRG) - set(commander_identity):
            query = query.filter(or_(Card.color_identity.is_(None), ~Card.color_identity.contains(c)))
    sort = [Card.name]
    if _flag_arg('lands_first'):
        # In SQL, so that the row limit doesn't cut off lands late in the alphabet.
        # Spaces around both sides match the word only, like deck_edit.is_land.
        sort.insert(0, db.case(((' ' + Card.type_line + ' ').like('% Land %'), 0), else_=1))
    cards = query.order_by(*sort).limit(None if favourites or commanders_only else 400).all()
    if commanders_only:
        cards = [c for c in cards if can_be_commander(c.type_line, c.oracle_text)]

    grouped = {}
    order = []
    for c in cards:
        if c.name not in grouped:
            grouped[c.name] = []
            order.append(c.name)
        grouped[c.name].append(c)

    # Every copy of these names (the search and the row limit above may leave some out)
    all_copies = {}
    for card in Card.query.filter(Card.name.in_(order)).order_by(Card.id):
        all_copies.setdefault(card.name, []).append(card)
    uses = printing_uses(order)

    # Copies of each name per deck, counted as the deck rules count them
    in_deck, in_other_decks = {}, {}
    rows = (
        db.session.query(DeckCard.name, DeckCard.deck_id,
                         db.func.sum(COPIES_SQL))
        .filter(DeckCard.name.in_(order))
        .group_by(DeckCard.name, DeckCard.deck_id)
    )
    for name, used_in, copies_used in rows:
        if target_deck is not None and used_in == target_deck.id:
            in_deck[name] = copies_used
        else:
            in_other_decks[name] = in_other_decks.get(name, 0) + 1

    results = []
    for name in order:
        copies = grouped[name]
        primary = next((c for c in copies if c.foil and c.image_uri), None) or next((c for c in copies if c.image_uri), copies[0])
        identity_set = parse_color_identity(primary.color_identity) if primary.color_identity else set()
        if commander_identity is not None and not color_identity_legal(identity_set, commander_identity):
            continue
        type_line = first_known(all_copies[name], 'type_line')
        printings = printings_of(all_copies[name], uses)
        results.append({
            'name': primary.name,
            'scryfall_id': primary.scryfall_id,
            'image_uri': primary.image_uri,
            'mana_cost': primary.mana_cost,
            'type_line': type_line,
            'set_code': primary.set_code,
            'colors': primary.colors.split(',') if primary.colors else [],
            'color_identity': primary.color_identity.split(',') if primary.color_identity else [],
            'foil': any(bool(c.foil) for c in copies),
            'total_owned': sum(c.quantity or 0 for c in all_copies[name]),
            'allows_many': owned_allows_many(type_line, all_copies[name]),
            'in_deck': in_deck.get(name, 0),
            'in_other_decks': in_other_decks.get(name, 0),
            'printings_count': len(printings),
            'printings': printings,
            'matched_text': matched_text(first_known(copies, 'oracle_text'), terms),
        })
        if len(results) >= 60 and not (favourites or commanders_only):
            break

    return jsonify(results)


# ── Stats API ─────────────────────────────────────────────────────────────────

@main.route('/api/stats')
def api_stats():
    """Navbar totals: copies, unique names, decks and collection value (USD + CAD, Lightly Played)."""
    rate = pricing.get_usd_to_cad_rate()
    total_cards = db.session.query(db.func.sum(Card.quantity)).scalar() or 0
    unique_cards = db.session.query(db.func.count(db.func.distinct(Card.name))).scalar() or 0
    total_decks = Deck.query.count()

    rows = db.session.query(Card.quantity, Card.foil, Card.price_usd, Card.price_usd_foil).all()
    total_value_usd = 0.0
    for qty, foil, usd, usd_foil in rows:
        nm = (usd_foil if usd_foil is not None else usd) if foil else (usd if usd is not None else usd_foil)
        if nm is not None:
            total_value_usd += pricing.lp_price(nm) * (qty or 0)

    total_value_usd = round(total_value_usd, 2)
    total_value_cad = round(total_value_usd * rate, 2)
    return jsonify({
        'total_cards': total_cards,
        'unique_cards': unique_cards,
        'total_decks': total_decks,
        'total_value_usd': total_value_usd,
        'total_value_cad': total_value_cad,
        'total_value_usd_fmt': f"${total_value_usd:,.2f}",
        'total_value_cad_fmt': f"C${total_value_cad:,.2f}",
        'usd_cad_rate': rate,
        'lp_factor': pricing.LP_PRICE_FACTOR,
    })


@main.route('/api/currency')
def api_currency():
    """Current USD→CAD exchange rate."""
    return jsonify({'from': 'USD', 'to': 'CAD', 'rate': pricing.get_usd_to_cad_rate()})


@main.route('/api/collection/refresh-prices', methods=['POST'])
def api_refresh_prices():
    """Re-fetch Scryfall prices for every printing in the collection."""
    rate = pricing.get_usd_to_cad_rate()
    cards = Card.query.all()
    if not cards:
        return jsonify({'success': True, 'updated': 0, 'message': 'No cards to update.'})

    # lookup_cards_bulk sends each distinct printing once
    entries = [
        {'scryfall_id': c.scryfall_id} if c.scryfall_id else {'name': c.name, 'set_code': c.set_code}
        for c in cards
    ]
    card_map = scryfall_client.lookup_cards_bulk(entries)

    updated_count = 0
    now = datetime.utcnow()
    for c in cards:
        # A known printing only takes its own price, never another printing's
        if c.scryfall_id:
            flat = card_map.get(c.scryfall_id)
        else:
            flat = card_map.get((c.name.lower(), c.set_code)) or card_map.get((c.name.lower(), None))
        if not flat:
            continue
        if not c.type_line:   # reversible cards imported before their faces were read
            c.type_line, c.cmc = flat['type_line'], flat['cmc']
            c.mana_cost, c.oracle_text = flat['mana_cost'], flat['oracle_text']
        c.price_usd = flat.get('price_usd')
        c.price_usd_foil = flat.get('price_usd_foil')
        c.price_market3 = flat.get('price_market3')
        active = pricing.active_usd_price(c)
        c.price_cad = round(active * rate, 2) if active is not None else None
        c.prices_updated_at = now
        updated_count += 1

    db.session.commit()
    return jsonify({
        'success': True,
        'updated': updated_count,
        'rate_usd_cad': rate,
        'message': f'Updated prices for {updated_count} of {len(cards)} printings.',
    })


# ── SORTING sync API ──────────────────────────────────────────────────────────

@main.route('/api/sorting/sync-data')
def api_sorting_sync_data():
    """Every deck with its card list, for the SORTING builder's "Load from Local Collection".

    Stripe colours are not assigned here: the SORTING page gives each deck the
    palette colour matching its slot number.
    """
    decks = Deck.query.order_by(Deck.name).all()
    cards_by_deck = {}
    for dc in DeckCard.query.order_by(DeckCard.id).all():
        cards_by_deck.setdefault(dc.deck_id, []).append(dc)

    deck_list = []
    for d in decks:
        deck_cards = cards_by_deck.get(d.id, [])
        commanders = [c.name for c in deck_cards if c.is_commander]
        deck_list.append({
            'id': d.id,
            'name': d.name,
            'commander': commanders[0] if commanders else '',
            'commander2': commanders[1] if len(commanders) > 1 else '',
            'list': '\n'.join(f'{dc.quantity} {dc.name}' for dc in deck_cards),
            'cards': [{'name': dc.name, 'quantity': dc.quantity, 'isCommander': dc.is_commander,
                       'isSideboard': dc.is_sideboard} for dc in deck_cards],
        })

    return jsonify({'decks': deck_list, 'count': len(deck_list)})
