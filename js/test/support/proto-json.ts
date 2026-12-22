import Long from "long";
import { decodeMessages, encodeResponseMessage, type OpenfeedGatewayMessage } from "@openfeed/sdk-js";
import { openfeedSchema, type EnumSchema, type FieldSchema, type FieldType, type ProtoSchema } from "./proto-schema";

// Reads fixture lines: protobuf's standard JSON mapping, with restrictions so a line can't silently lose precision or
// meaning. int64 values are decimal strings, never numbers; enums are a name or a number the enum defines; bytes are
// base64; unknown fields, null and two members of one oneof are errors. ts-proto writes a oneof as optional properties,
// so every `name?:` member of a message counts as one oneof. That holds for the messages the fixtures use
// (OpenfeedGatewayMessage, MarketUpdate, Trades_Entry, DepthPriceLevel_Entry).

const GATEWAY_MESSAGE: FieldType = { kind: "message", name: "OpenfeedGatewayMessage" };

type Json = Record<string, unknown>;

const getFields = (schema: ProtoSchema, typeName: string, where: string) => {
    const fields = schema.messages.get(typeName);
    if (!fields) {
        throw new Error(`${where}: unknown message type ${typeName}`);
    }
    return fields;
};

const getEnum = (schema: ProtoSchema, name: string): EnumSchema => {
    const found = schema.enums.get(name);
    if (!found) {
        throw new Error(`unknown enum ${name}`);
    }
    return found;
};

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

const fromBase64 = (text: string, where: string) => {
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    if (toBase64(bytes) !== text) {
        throw new Error(`${where}: invalid base64`);
    }
    return bytes;
};

const int64FromJson = (raw: unknown, where: string) => {
    if (typeof raw !== "string" || !/^-?\d+$/.test(raw)) {
        throw new Error(`${where}: int64 values must be decimal strings, got ${JSON.stringify(raw)}`);
    }
    const value = Long.fromString(raw);
    if (value.toString() !== raw.replace(/^(-?)0+(?=\d)/, "$1")) {
        throw new Error(`${where}: ${raw} doesn't fit in a signed int64`);
    }
    return value;
};

const enumFromJson = (schema: ProtoSchema, name: string, raw: unknown, where: string) => {
    const values = getEnum(schema, name);
    if (typeof raw === "string") {
        const value = values.byName.get(raw);
        if (value === undefined) {
            throw new Error(`${where}: ${name} has no value "${raw}"`);
        }
        return value;
    }
    if (typeof raw === "number" && values.byNumber.has(raw)) {
        return raw;
    }
    throw new Error(`${where}: invalid ${name} value ${JSON.stringify(raw)}`);
};

const scalarFromJson = (type: FieldType, raw: unknown, where: string): unknown => {
    if (type.kind === "number" && typeof raw === "number" && Number.isFinite(raw)) {
        return raw;
    }
    if ((type.kind === "string" && typeof raw === "string") || (type.kind === "boolean" && typeof raw === "boolean")) {
        return raw;
    }
    throw new Error(`${where}: expected a ${type.kind === "number" ? "finite number" : type.kind}`);
};

const defaultValue = (field: FieldSchema): unknown => {
    if (field.repeated) {
        return [];
    }
    if (field.oneofMember) {
        return undefined;
    }
    const defaults: Partial<Record<FieldType["kind"], unknown>> = {
        number: 0,
        enum: 0,
        string: "",
        boolean: false,
        int64: Long.ZERO,
        bytes: new Uint8Array(0),
    };
    return defaults[field.type.kind];
};

const nonMessageFromJson = (schema: ProtoSchema, type: FieldType, raw: unknown, where: string): unknown => {
    switch (type.kind) {
        case "int64":
            return int64FromJson(raw, where);
        case "bytes":
            if (typeof raw !== "string") {
                throw new Error(`${where}: bytes must be a base64 string`);
            }
            return fromBase64(raw, where);
        case "enum":
            return enumFromJson(schema, type.name, raw, where);
        case "unsupported":
            throw new Error(`${where}: the fixture reader doesn't support the field type "${type.text}"`);
        default:
            return scalarFromJson(type, raw, where);
    }
};

/** A JSON value as the decoder would give it, with every field of a message populated. */
const fromJson = (schema: ProtoSchema, type: FieldType, raw: unknown, where: string): unknown => {
    if (type.kind !== "message") {
        return nonMessageFromJson(schema, type, raw, where);
    }
    const fields = getFields(schema, type.name, where);
    if (!isObject(raw)) {
        throw new Error(`${where}: expected a JSON object for ${type.name}`);
    }
    const oneof = Object.keys(raw).filter((key) => fields.get(key)?.oneofMember);
    if (oneof.length > 1) {
        throw new Error(`${where}: the oneof members ${oneof.join(" and ")} are both set`);
    }
    const result: Json = Object.fromEntries([...fields.values()].map((field) => [field.name, defaultValue(field)]));
    for (const [key, value] of Object.entries(raw)) {
        const field = fields.get(key);
        const at = `${where}.${key}`;
        if (!field) {
            throw new Error(`${at}: ${type.name} has no field "${key}"`);
        }
        if (value === null) {
            throw new Error(`${at}: null isn't allowed; leave the field out`);
        }
        if (field.repeated && !Array.isArray(value)) {
            throw new Error(`${at}: expected an array`);
        }
        result[key] = Array.isArray(value)
            ? value.map((item: unknown, i) => fromJson(schema, field.type, item, `${at}[${String(i)}]`))
            : fromJson(schema, field.type, value, at);
    }
    return result;
};

const isDefault = (value: unknown): boolean => {
    if (Long.isLong(value)) {
        return value.isZero();
    }
    if (value instanceof Uint8Array) {
        return value.length === 0;
    }
    return value === 0 || value === "" || value === false;
};

/**
 * Canonical JSON: defaults left out (except a set oneof member and a present message), int64 as strings, enums by
 * name, bytes as base64, fields in the declarations' order. Two messages are the same if this gives the same text.
 */
const toJson = (schema: ProtoSchema, type: FieldType, value: unknown): unknown => {
    if (Long.isLong(value)) {
        return value.toString();
    }
    if (value instanceof Uint8Array) {
        return toBase64(value);
    }
    if (type.kind === "enum" && typeof value === "number") {
        return getEnum(schema, type.name).byNumber.get(value) ?? value;
    }
    if (type.kind !== "message" || !isObject(value)) {
        return value;
    }
    const entries = [...getFields(schema, type.name, type.name).values()].flatMap((field): [string, unknown][] => {
        const item = value[field.name];
        if (item === undefined || (Array.isArray(item) && item.length === 0)) {
            return [];
        }
        if (Array.isArray(item)) {
            return [[field.name, item.map((each: unknown) => toJson(schema, field.type, each))]];
        }
        if (field.type.kind !== "message" && !field.oneofMember && isDefault(item)) {
            return [];
        }
        return [[field.name, toJson(schema, field.type, item)]];
    });
    return Object.fromEntries(entries);
};

/** Encodes with the client's wire encoder and decodes with its decoder: what OpenFeedClient hands to its listeners. */
const wireRoundTrip = (message: OpenfeedGatewayMessage): OpenfeedGatewayMessage => {
    const decoded = [...decodeMessages(encodeResponseMessage(message))];
    if (decoded.length !== 1) {
        throw new Error(`the wire round trip gave ${String(decoded.length)} messages`);
    }
    return decoded[0];
};

/**
 * One fixture line as the message the SDK receives, every field populated. Throws if the line doesn't survive the wire
 * unchanged: proto `float` fields are 32-bit, so a value has to be exact in float32.
 */
export const decodeFixtureLine = (line: string, where: string): OpenfeedGatewayMessage => {
    const schema = openfeedSchema;
    const parsed = fromJson(schema, GATEWAY_MESSAGE, JSON.parse(line), where) as OpenfeedGatewayMessage;
    const decoded = wireRoundTrip(parsed);
    const before = JSON.stringify(toJson(schema, GATEWAY_MESSAGE, parsed));
    const after = JSON.stringify(toJson(schema, GATEWAY_MESSAGE, decoded));
    if (before !== after) {
        throw new Error(`${where}: the message changed on the wire (use float32-exact values)\n  before: ${before}\n  after:  ${after}`);
    }
    return decoded;
};
