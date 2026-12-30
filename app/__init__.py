"""Flask application factory. The SQLite database lives in ``data/collection.db``."""
import os
from flask import Flask
from flask_sqlalchemy import SQLAlchemy

db = SQLAlchemy()


def create_app():
    app = Flask(__name__)

    # In Docker, /app/data is a mounted volume (MTG_DATA_PATH in docker-compose)
    data_dir = os.path.join(os.path.dirname(os.path.dirname(__file__)), 'data')
    os.makedirs(data_dir, exist_ok=True)

    app.config['SQLALCHEMY_DATABASE_URI'] = (
        f'sqlite:///{os.path.join(data_dir, "collection.db")}'
    )
    app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False
    app.config['SECRET_KEY'] = os.environ.get('SECRET_KEY', 'dev-secret-key')

    db.init_app(app)

    from .routes import main
    app.register_blueprint(main)

    with app.app_context():
        db.create_all()
        _migrate_columns()
        _merge_condition_rows()
        _rename_reversible_cards()
        _merge_deck_rows()   # last: a filled-in finish or a new name can make two rows the same

    return app


def _merge_condition_rows():
    """Condition is no longer tracked: merge rows that differed only by it.

    Runs once per database. Afterwards every ``cards.condition`` is NULL, so the
    check at the top finds nothing on later starts.
    """
    from .models import Card
    try:
        if Card.query.filter(Card.condition.isnot(None)).first() is None:
            return
        keep = {}
        merged = 0
        for card in Card.query.order_by(Card.id).all():
            ident = card.scryfall_id or f'{card.name}|{card.set_code}|{card.collector_number}'
            key = (ident, bool(card.foil), card.storage_location or None)
            target = keep.get(key)
            if target is None:
                card.condition = None
                keep[key] = card
                continue
            target.quantity = (target.quantity or 0) + (card.quantity or 0)
            if target.purchase_price is None:
                target.purchase_price = card.purchase_price
            db.session.delete(card)
            merged += 1
        db.session.commit()
        if merged:
            print(f'Condition removed: merged {merged} collection row(s) that differed only by condition.')
    except Exception as e:
        db.session.rollback()
        print(f'Migration notice (condition merge): {e}')


def _rename_reversible_cards():
    """Rename reversible cards stored as "X // X" to "X" so they match X in decks.

    They are recognised by their empty type line; art cards and double-faced
    tokens with two equal names have one and are left alone.
    """
    from .models import Card, DeckCard
    try:
        for model in (Card, DeckCard):
            blank = db.or_(model.type_line.is_(None), model.type_line == '')
            for row in model.query.filter(model.name.like('% // %'), blank).all():
                halves = row.name.split(' // ')
                if len(halves) == 2 and halves[0] == halves[1]:
                    row.name = halves[0]
        db.session.commit()
    except Exception as e:
        db.session.rollback()
        print(f'Migration notice (reversible cards): {e}')


def _merge_deck_rows():
    """Merge deck rows for the same printing, finish and section. Does nothing when there are none."""
    from .deck_edit import merge_duplicate_rows
    try:
        merged = merge_duplicate_rows()
        db.session.commit()
        if merged:
            print(f'Merged {merged} repeated deck row(s).')
    except Exception as e:
        db.session.rollback()
        print(f'Migration notice (deck row merge): {e}')


def _migrate_columns():
    """Add columns introduced after a database was created.

    ``db.create_all()`` creates missing tables but never alters existing ones,
    so new columns are added here with ``ALTER TABLE``.
    """
    from sqlalchemy import text
    try:
        with db.engine.connect() as conn:
            result = conn.execute(text("PRAGMA table_info(cards)"))
            existing_cols = {row[1] for row in result.fetchall()}

            new_cols = {
                'price_usd': 'FLOAT',
                'price_usd_foil': 'FLOAT',
                'price_cad': 'FLOAT',
                'price_cardkingdom': 'FLOAT',
                'price_market3': 'FLOAT',
                'prices_updated_at': 'DATETIME',
            }
            for col_name, col_type in new_cols.items():
                if col_name not in existing_cols:
                    conn.execute(text(f"ALTER TABLE cards ADD COLUMN {col_name} {col_type}"))

            # DeckCard.color_identity (Commander colour restrictions)
            try:
                deck_cards_result = conn.execute(text("PRAGMA table_info(deck_cards)"))
                deck_cards_cols = {row[1] for row in deck_cards_result.fetchall()}
                if deck_cards_cols and 'color_identity' not in deck_cards_cols:
                    conn.execute(text("ALTER TABLE deck_cards ADD COLUMN color_identity VARCHAR(50)"))
            except Exception:
                pass

            # Empty or numeric formats (Archidekt format IDs such as "3") become Commander
            try:
                decks_result = conn.execute(text("SELECT name FROM sqlite_master WHERE type='table' AND name='decks'"))
                if decks_result.fetchone() is not None:
                    conn.execute(text(
                        "UPDATE decks SET format = 'Commander' "
                        "WHERE format IS NULL OR TRIM(format) = '' "
                        "OR TRIM(format) NOT GLOB '*[^0-9]*'"
                    ))
            except Exception:
                pass
            decks_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(decks)")).fetchall()}
            if decks_cols and 'reuse_rank' not in decks_cols:
                conn.execute(text("ALTER TABLE decks ADD COLUMN reuse_rank INTEGER"))
            conn.commit()

            # DeckCard.foil. One transaction: the backfill only runs on the start
            # that adds the column, so a failure must undo the column too.
            try:
                foil_cols = {row[1] for row in conn.execute(text("PRAGMA table_info(deck_cards)")).fetchall()}
                if foil_cols and 'foil' not in foil_cols:
                    conn.exec_driver_sql("BEGIN")   # SQLite's driver does not open one for ALTER
                    conn.execute(text("ALTER TABLE deck_cards ADD COLUMN foil BOOLEAN NOT NULL DEFAULT 0"))
                    # Foil only when every owned copy of that printing is foil
                    conn.execute(text(
                        "UPDATE deck_cards SET foil = 1 WHERE scryfall_id IN "
                        "(SELECT scryfall_id FROM cards WHERE scryfall_id IS NOT NULL "
                        "GROUP BY scryfall_id HAVING MIN(foil) = 1)"
                    ))
                    conn.commit()
            except Exception as e:
                conn.rollback()
                print(f"Migration notice (deck card finish): {e}")
    except Exception as e:
        print(f"Migration notice: {e}")

