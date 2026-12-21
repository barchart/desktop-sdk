"""The state fixtures in ../fixtures/state (../js/docs/design.md §9): each case replays its stream through an instrument
store and checks the market's quote, book and cumulative volume after the lines it names. The fixtures name fields as
the TypeScript SDK does (camelCase), so the state is read into that shape before comparing.
"""

import dataclasses
import json
import re
from datetime import UTC, date, datetime
from functools import cache
from pathlib import Path
from typing import Any

import pytest
from fixture_json import FixtureError, decode_fixture_line
from helpers import quiet
from openfeed.generated import openfeed_api_pb2, openfeed_pb2

from barchart_desktop_sdk._store import InstrumentStore

FOLDER = Path(__file__).resolve().parents[2] / "fixtures" / "state"
TOLERANCE = 1e-9


class _Missing:
    """A field the fixture names that the state doesn't have, so the comparison fails on it."""

    def __repr__(self) -> str:
        return "<missing>"


_MISSING = _Missing()


@cache
def load_stream(stream: str) -> tuple[openfeed_api_pb2.OpenfeedGatewayMessage, ...]:
    path = FOLDER / stream
    if not path.is_file():
        msg = f"no stream {stream}"
        raise FixtureError(msg)
    lines = path.read_text(encoding="utf-8").rstrip().split("\n")
    return tuple(decode_fixture_line(line, f"{stream}:{i}") for i, line in enumerate(lines, 1))


def load_cases() -> list[dict[str, Any]]:
    return [json.loads(path.read_text(encoding="utf-8")) for path in sorted(FOLDER.glob("*.json"))]


def get_market_id(messages: tuple[openfeed_api_pb2.OpenfeedGatewayMessage, ...], symbol: str | None) -> str:
    """The market id of `symbol`'s definition, or of the stream's only definition."""
    definitions = [m.instrumentDefinition for m in messages if m.HasField("instrumentDefinition")]
    symbols = list(dict.fromkeys(d.symbol for d in definitions))
    name = symbol if symbol is not None else (symbols[0] if len(symbols) == 1 else None)
    for d in definitions:
        if d.symbol == name:
            return str(d.marketId)
    msg = f"name one of {', '.join(symbols)}"
    raise FixtureError(msg)


def _camel(name: str) -> str:
    return re.sub(r"_([a-z])", lambda m: m.group(1).upper(), name)


def to_plain(value: object) -> object:
    """State as the fixtures write it: camelCase names, times as ISO strings to the millisecond, trade dates as
    "YYYY-MM-DD", absent values as None.
    """
    if isinstance(value, datetime):
        # truncated to the millisecond, as the TypeScript SDK's Date
        return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, tuple | list):
        return [to_plain(item) for item in value]
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {_camel(field.name): to_plain(getattr(value, field.name)) for field in dataclasses.fields(value)}
    return value


def _status_name(status: int | None) -> str | None:
    """A trading status by name, from the enum of the field the SDK reads it from."""
    if status is None:
        return None
    values = openfeed_pb2.InstrumentStatus.DESCRIPTOR.fields_by_name["tradingStatus"].enum_type
    assert values is not None
    return values.values_by_number[status].name


def get_state(store: InstrumentStore, market_id: str) -> dict[str, object]:
    quote = store.get_quote_by_id(market_id)
    plain_quote: Any = to_plain(quote)
    if quote is not None:
        plain_quote["status"]["trading"] = _status_name(quote.status.trading)
        plain_quote["status"]["prior"] = _status_name(quote.status.prior)
    return {"quote": plain_quote, "book": to_plain(store.get_book_by_id(market_id)), "cv": to_plain(store.get_cumulative_volume_by_id(market_id))}


def project(expected: object, actual: object) -> object:
    """`actual` cut down to the fields `expected` names, so a quote is checked only on those, with a number that isn't a
    whole one taken as equal within the tolerance. Lists keep their length, so a book side or CV is checked whole.
    """
    if isinstance(expected, float) and not expected.is_integer() and isinstance(actual, int | float) and not isinstance(actual, bool):
        return expected if abs(expected - actual) <= TOLERANCE else actual
    if isinstance(expected, list) and isinstance(actual, list):
        return [project(expected[i] if i < len(expected) else None, item) for i, item in enumerate(actual)]
    if isinstance(expected, dict) and isinstance(actual, dict):
        return {key: project(item, actual.get(key, _MISSING)) for key, item in expected.items()}
    return actual


CASES = load_cases()


def test_has_a_case_for_every_stream_and_a_stream_for_every_case() -> None:
    assert sorted(c["stream"] for c in CASES) == sorted(path.name for path in FOLDER.glob("*.jsonl"))


@pytest.mark.parametrize(
    ("stream", "checkpoint"),
    [pytest.param(c["stream"], cp, id=f"{c['stream']}::{cp['name']} (line {cp['afterLine']})") for c in CASES for cp in c["checkpoints"]],
)
def test_state_fixture(stream: str, checkpoint: dict[str, Any]) -> None:
    messages = load_stream(stream)
    after_line = checkpoint["afterLine"]
    if not 1 <= after_line <= len(messages):
        msg = f"{stream} has no line {after_line}"
        raise FixtureError(msg)
    store = InstrumentStore(quiet)
    for message in messages[:after_line]:
        store.apply(message)
    state = get_state(store, get_market_id(messages, checkpoint.get("symbol")))
    expected = checkpoint["expect"]
    actual = {part: state[part] for part in expected}
    assert project(expected, actual) == expected
