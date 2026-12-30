"""What the card finder searches for: words in the card text, and cards that can be a commander."""
import re

_STRAIGHT_QUOTES = str.maketrans('“”„‘’', '"""\'\'')   # as phones type them


def text_terms(q):
    """The words and "quoted phrases" of a text search, in lower case."""
    q = (q or '').translate(_STRAIGHT_QUOTES).lower()
    found = (phrase.strip() or word for phrase, word in re.findall(r'"([^"]*)"?|([^\s"]+)', q))
    return [term for term in found if term]


def matched_text(oracle_text, terms):
    """The lines of the card text to show for a match: the best one, and others for words it lacks."""
    lines = (oracle_text or '').split('\n')
    missing, chosen = set(terms), set()
    while missing:
        found, i = max(((sum(term in line.lower() for term in missing), -i) for i, line in enumerate(lines)))
        if not found:
            break
        chosen.add(-i)
        missing -= {term for term in missing if term in lines[-i].lower()}
    return '\n'.join(lines[i] for i in sorted(chosen))


def can_be_commander(type_line, oracle_text):
    """Legendary creatures, vehicles, spacecraft that become creatures, Backgrounds, and cards that say so.

    Only the front face counts.
    """
    text = (oracle_text or '').lower()
    if 'can be your commander' in text:
        return True
    types = set((type_line or '').split('//')[0].split())
    if 'Legendary' not in types:
        return False
    return bool(types & {'Creature', 'Vehicle', 'Background'}) or (
        'Spacecraft' in types and 'artifact creature at' in text)
