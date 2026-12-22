import { InstrumentTradingStatus, type OpenfeedGatewayMessage } from "@openfeed/sdk-js";
import { describe, expect, it } from "vitest";
import { InstrumentStore } from "../src/instrument-store";
import { TradeDate } from "../src/trade-date";
import { quiet } from "./helpers";
import { decodeFixtureLine } from "./support/proto-json";

// The state fixtures in ../../fixtures/state (docs/design.md §9): each case replays its stream through an instrument
// store and checks the market's quote, book and cumulative volume after the lines it names.

interface Checkpoint {
    name: string;
    afterLine: number;
    /** The market's symbol, when the stream defines more than one. */
    symbol?: string;
    expect: { quote?: object | null; book?: object | null; cv?: unknown[] | null };
}

interface FixtureCase {
    stream: string;
    rule: string;
    checkpoints: Checkpoint[];
}

const FOLDER = "../../fixtures/state/";

const streams = import.meta.glob<string>("../../fixtures/state/*.jsonl", { query: "?raw", import: "default", eager: true });
const cases = import.meta.glob<FixtureCase>("../../fixtures/state/*.json", { import: "default", eager: true });

const loadStream = (stream: string): OpenfeedGatewayMessage[] => {
    const path = FOLDER + stream;
    if (!(path in streams)) {
        throw new Error(`no stream ${stream}`);
    }
    return streams[path]
        .trimEnd()
        .split("\n")
        .map((line, i) => decodeFixtureLine(line, `${stream}:${String(i + 1)}`));
};

/** The market id of `symbol`'s definition, or of the stream's only definition. */
const getMarketId = (messages: OpenfeedGatewayMessage[], symbol: string | undefined): string => {
    const definitions = messages.flatMap((m) => (m.instrumentDefinition ? [m.instrumentDefinition] : []));
    const symbols = [...new Set(definitions.map((d) => d.symbol))];
    const name = symbol ?? (symbols.length === 1 ? symbols[0] : undefined);
    const definition = definitions.find((d) => d.symbol === name);
    if (!definition) {
        throw new Error(`name one of ${symbols.join(", ")}`);
    }
    return definition.marketId.toString();
};

/** State as the fixtures write it: times as ISO strings, trade dates as "YYYY-MM-DD", absent values as null. */
const toPlain = (value: unknown): unknown => {
    if (value === undefined || value === null) {
        return null;
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (value instanceof TradeDate) {
        return value.toString();
    }
    if (Array.isArray(value)) {
        return value.map(toPlain);
    }
    if (typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toPlain(item)]));
    }
    return value;
};

const statusName = (status: InstrumentTradingStatus | null) => (status === null ? null : InstrumentTradingStatus[status]);

const getState = (store: InstrumentStore, marketId: string) => {
    const quote = store.getQuoteById(marketId);
    return {
        quote: quote
            ? toPlain({ ...quote, status: { ...quote.status, trading: statusName(quote.status.trading), prior: statusName(quote.status.prior) } })
            : null,
        book: toPlain(store.getBookById(marketId)),
        cv: toPlain(store.getCumulativeVolumeById(marketId)?.map(({ price, volume }) => ({ price, volume }))),
    };
};

const TOLERANCE = 1e-9;

/**
 * `actual` cut down to the fields `expected` names, so a quote is checked only on those, with a number that isn't a
 * whole one taken as equal within the tolerance. Arrays keep their length, so a book side or CV is checked whole.
 */
const project = (expected: unknown, actual: unknown): unknown => {
    if (typeof expected === "number" && typeof actual === "number" && !Number.isInteger(expected)) {
        return Math.abs(expected - actual) <= TOLERANCE ? expected : actual;
    }
    if (Array.isArray(expected) && Array.isArray(actual)) {
        return actual.map((item: unknown, i) => project(expected[i], item));
    }
    if (typeof expected === "object" && expected !== null && typeof actual === "object" && actual !== null && !Array.isArray(actual)) {
        const fields = actual as Record<string, unknown>;
        return Object.fromEntries(Object.entries(expected).map(([key, item]) => [key, project(item, key in fields ? fields[key] : undefined)]));
    }
    return actual;
};

const fixtureCases = Object.values(cases);

describe("state fixtures", () => {
    it("has a case for every stream, and a stream for every case", () => {
        const named = fixtureCases.map((c) => FOLDER + c.stream).sort();
        expect(named).toEqual(Object.keys(streams).sort());
    });

    describe.each(fixtureCases.map((c) => [c.stream, c] as const))("%s", (_, { stream, checkpoints }) => {
        it.each(checkpoints.map((c) => [`${c.name} (line ${String(c.afterLine)})`, c] as const))("%s", (__, checkpoint) => {
            const messages = loadStream(stream);
            if (checkpoint.afterLine < 1 || checkpoint.afterLine > messages.length) {
                throw new Error(`${stream} has no line ${String(checkpoint.afterLine)}`);
            }
            const store = new InstrumentStore(quiet);
            for (const message of messages.slice(0, checkpoint.afterLine)) {
                store.apply(message);
            }
            const state = getState(store, getMarketId(messages, checkpoint.symbol));
            const actual = Object.fromEntries(Object.keys(checkpoint.expect).map((part) => [part, state[part as keyof typeof state]]));
            expect(project(checkpoint.expect, actual)).toEqual(checkpoint.expect);
        });
    });
});
