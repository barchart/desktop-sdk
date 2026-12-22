# State fixtures

Small, hand-written scenarios that check how Openfeed messages become an SDK's state: the quote record, the order book and the cumulative volume. Every SDK runs the same files, so they behave the same. Each scenario is a message stream, `<name>.jsonl`, and a test case, `<name>.json`. The format is in [`js/docs/design.md` §9](../../js/docs/design.md#9-portability-and-fixtures).

Each SDK's tests run them: `yarn test` in `js/` (`test/state-fixtures.test.ts`), and `uv run pytest` in `python/` (`tests/test_state_fixtures.py`).

## Writing a scenario

A scenario checks one rule: a subscription response, a definition, a snapshot, then the few updates that exercise the rule. Name it after what it covers (`cv-trades`, `depth-index-bounds`); the prefix groups it: `quote-`, `dates-`, `depth-`, `cv-`, `instrument-`.

**Expected values are written by hand,** from the Openfeed rules and the SDK's [reference](../../js/docs/reference.md), never copied from what the code gives. A case's `rule` says what the scenario checks, in a sentence or two.

## Streams

- **One message per line:** protobuf's standard JSON mapping, with camelCase field names. Lines are numbered from 1; no blank lines or comments.
- **`int64`:** always a decimal string (`"1791395998123456789"`), so nanosecond timestamps and raw prices keep their precision.
- **Enums:** by name (`"OFFER"`), or by a number the enum defines. **`bytes`:** base64.
- **oneof:** at most one member set (`marketUpdate.bbo` or `marketUpdate.trades`, never both).
- **`float` fields are 32-bit on the wire:** use values that are exact in float32 (`0.25`, not `0.1`).

The readers (TypeScript's and Python's) send each line through the wire format, so the SDK sees what the Openfeed client hands it. They reject unknown fields, `null`, numeric `int64` values, two members of one oneof, and values that change on the wire.

## Cases

```json
{
    "stream": "cv-trades.jsonl",
    "rule": "Trades away from session.last are added as they come; trades at session.last are summed and added last.",
    "checkpoints": [
        {
            "name": "trades-around-last",
            "afterLine": 4,
            "expect": {
                "quote": { "session": { "last": 5750.5, "lastSize": 5 } },
                "cv": [
                    { "price": 5750, "volume": 10 },
                    { "price": 5750.25, "volume": 5 },
                    { "price": 5750.5, "volume": 5 }
                ]
            }
        }
    ]
}
```

- A checkpoint checks only the parts it names (`quote`, `book`, `cv`), and in a quote only the groups and fields it names. A book side and the cumulative volume are checked whole.
- `null` checks that the part, or the field, isn't there.
- `symbol` picks the market when the stream defines more than one.
- Prices compare within `1e-9`, whole numbers exactly.
